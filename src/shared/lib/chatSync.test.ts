import { readLocalChat, readLocalMirror } from "./localChats";
import { beginChatBackupPause, finishChatBackupPause } from "./chatBackupActivity";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatSync,
  type SyncActivity,
  resetLocalBackupState,
  stashPendingDeletion,
  stashPendingTarget,
} from "./chatSync";
import { decryptEvent, encryptBlob, encryptEvent } from "./crypto";
import { mediaFromDataUrl, userMessage } from "./messages";
import { collectChatBlobIds, extractChatBlobs } from "./opfs-chat";
import * as chatBlobs from "./opfs-chat";
import { readJson, readText, writeJson, writeText } from "./opfs-core";
import { MAX_BACKUP_OBJECT_BYTES } from "./backupLifecycle";
import * as opfs from "./opfs-core";
import * as api from "./storeClient";
import { MemoryOpfs } from "./test-support/memoryOpfs";
import { diffChat, encodeLines } from "./chatLog";
import { encodeHistory, readChatHistory } from "./localChats";
import type { Chat } from "@/shared/types/chat";
import { exportFolderAsZip } from "./opfs-zip";
import { generateStoreKey } from "./test-support/storeKey";
import { fileDigest } from "./fileSyncStorage";

vi.mock("./storeClient", async (original) => ({
  ServerError: (await original<typeof import("./storeClient")>()).ServerError,
  listChats: vi.fn(),
  readEvents: vi.fn(),
  appendEvents: vi.fn(),
  appendChatBatch: vi.fn(),
  headBlob: vi.fn(),
  getBlob: vi.fn(),
  putBlob: vi.fn(),
  deleteChat: vi.fn(),
  compactChat: vi.fn(),
}));
const memory = new MemoryOpfs();

/** Web Locks with real exclusion; shared requests (the reset fence) run concurrently. */
function stubWebLocks(onAcquire?: (name: string) => void): void {
  const locks = new Map<string, Promise<unknown>>();
  const request = (name: string, options: unknown, callback?: () => Promise<unknown>) => {
    const fn = typeof options === "function" ? (options as () => Promise<unknown>) : callback!;
    if (typeof options === "object" && options && "mode" in options && options.mode === "shared") return fn();
    const run = () => {
      onAcquire?.(name);
      return fn();
    };
    const result = (locks.get(name) ?? Promise.resolve()).then(run, run);
    locks.set(
      name,
      result.catch(() => {}),
    );
    return result;
  };
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => memory.root }, locks: { request } });
}
const chat = (): Chat => ({
  id: "chat",
  created: new Date("2026-01-01"),
  updated: new Date("2026-01-02"),
  model: null,
  messages: [userMessage("hello")],
  resume: { resumeState: { threadId: "chat", runId: "run" } },
  metadata: { classification: { category: "coding" } },
});

beforeEach(() => {
  memory.reset();
  vi.resetAllMocks();
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => memory.root } });
  vi.mocked(api.listChats).mockResolvedValue([]);
  vi.mocked(api.readEvents).mockResolvedValue([]);
  vi.mocked(api.appendEvents).mockImplementation(async (_id, seq, events) => ({ newSeq: seq + events.length }));
  vi.mocked(api.appendChatBatch).mockResolvedValue(null);
  vi.mocked(api.headBlob).mockResolvedValue(true);
});

it("uploads a newer native save written without an outbox after the chat was backed up", async () => {
  const dek = await generateStoreKey();
  const first = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await first.saveChat(chat());
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  const edited = { ...chat(), title: "edited by another build", updated: new Date("2026-01-03") };
  await writeJson("chats/chat/chat.json", await extractChatBlobs(edited));
  vi.mocked(api.appendEvents).mockClear();

  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await sync.flushPending();

  expect(api.appendEvents).toHaveBeenCalledWith("chat", 1, expect.any(Array));
  expect((await readChatHistory("chat"))?.chat).toMatchObject({ title: edited.title });
  expect(await readJson("chats/chat/target.json")).toBeUndefined();
});

it("leaves an oversized attachment pending without reading it or blocking other chats", async () => {
  await stashPendingTarget({
    ...chat(),
    messages: [userMessage([mediaFromDataUrl("data:image/png;base64,AQ==", "large.png", "image")])],
  });
  await stashPendingTarget({ ...chat(), id: "other" });
  vi.mocked(api.headBlob).mockResolvedValue(false);
  const attachment = new Blob();
  vi.spyOn(attachment, "size", "get").mockReturnValue(MAX_BACKUP_OBJECT_BYTES + 1);
  const readBytes = vi.spyOn(attachment, "arrayBuffer");
  const getChatBlob = vi.spyOn(chatBlobs, "getChatBlob").mockResolvedValue(attachment);
  try {
    const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
    const activity = vi.fn<(value: SyncActivity) => void>();
    sync.subscribeActivity(activity);
    await sync.flushPending();

    expect(getChatBlob).toHaveBeenCalledOnce();
    expect(readBytes).not.toHaveBeenCalled();
    expect(api.putBlob).not.toHaveBeenCalled();
    expect(api.appendEvents).toHaveBeenCalledExactlyOnceWith("other", 0, expect.any(Array));
    expect(await readJson("chats/chat/target.json")).toBeDefined();
    expect(activity).toHaveBeenLastCalledWith(
      expect.objectContaining({ pendingCount: 1, lastError: expect.stringContaining("backup limit") }),
    );
  } finally {
    getChatBlob.mockRestore();
  }
});

it("uploads and restores an already pending message that exceeded the old chat entry limit", async () => {
  const dek = await generateStoreKey();
  const content = "x".repeat(13 * 1024 * 1024);
  await stashPendingTarget({ ...chat(), messages: [userMessage(content), userMessage("later message")] });
  const device = { userId: "user", accountId: "user", dek };
  const sync = await ChatSync.create(device);
  await sync.flushPending();

  const events = vi
    .mocked(api.appendEvents)
    .mock.calls.flatMap(([, seq, frames]) => frames.map((frame, i) => ({ ...frame, seq: seq + i + 1 })));
  expect(events.some(({ frame }) => frame.length > 16 * 1024 * 1024)).toBe(true);
  expect(await readJson("chats/chat/target.json")).toBeUndefined();

  memory.reset();
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: events.length, updated: "2026-01-02" }]);
  vi.mocked(api.readEvents).mockResolvedValue(events);
  const restored = await (await ChatSync.create(device)).pull();
  expect(restored[0]?.messages.map((message) => message.parts)).toEqual([
    [{ type: "text", content }],
    [{ type: "text", content: "later message" }],
  ]);
});

it("unlocks and pulls while another tab rewrites each file between getFile and its read", async () => {
  const dek = await generateStoreKey();
  const device = { userId: "user", accountId: "user", dek };
  const saved = chat();
  await (await ChatSync.create(device)).saveChat(saved);
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  const events = vi
    .mocked(api.appendEvents)
    .mock.calls.flatMap(([, seq, frames]) => frames.map((frame, i) => ({ ...frame, seq: seq + i + 1 })));
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: events.length, updated: "2026-01-02" }]);
  vi.mocked(api.readEvents).mockResolvedValue(events);
  const rewritten = new Set<string>();
  memory.beforeSnapshotRead = async (path) => {
    if (rewritten.has(path)) return;
    rewritten.add(path);
    memory.put(path, memory.files.get(path)!);
  };

  const restored = await (await ChatSync.create(device)).pull();

  expect(rewritten).toContain("_sync/state.json");
  expect(rewritten).toContain("chats/chat/history.jsonl");
  expect(restored).toMatchObject([{ id: "chat", messages: saved.messages }]);
  expect(await readJson("_sync/state.json")).toMatchObject({ heads: { chat: events.length } });
});

it("reads chat history that was rewritten between its checkpoint and full-log reads", async () => {
  const dek = await generateStoreKey();
  const saved = chat();
  await (await ChatSync.create({ userId: "user", accountId: "user", dek })).saveChat(saved);
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  let reads = 0;
  memory.beforeSnapshotRead = async (path) => {
    if (path === "chats/chat/history.jsonl" && ++reads === 2) memory.put(path, memory.files.get(path)!);
  };

  const history = await readChatHistory("chat");
  expect(history?.chat?.messages.map((message) => message.parts)).toEqual(saved.messages.map((m) => m.parts));
  expect(reads).toBe(4);
});

it("keeps the pre-migration record when turning on backup converts an older chat", async () => {
  const legacy = {
    id: "chat",
    title: "old format",
    created: "2026-01-01T00:00:00.000Z",
    updated: "2026-01-02T00:00:00.000Z",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  };
  memory.put("chats/chat/chat.json", JSON.stringify(legacy));
  await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  expect(await readJson("chats/chat/chat.legacy.json")).toEqual(legacy);
  expect(await readJson("chats/chat/chat.json")).toHaveProperty("version");
});

it("names the chat that cannot be backed up until it uploads or is deleted", async () => {
  const content = "x".repeat(33 * 1024 * 1024);
  await stashPendingTarget({ ...chat(), id: "huge", messages: [userMessage(content)] });
  await stashPendingTarget({ ...chat(), id: "fine" });
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  let activity!: SyncActivity;
  sync.subscribeActivity((value) => (activity = value));
  await sync.flushPending();

  expect(activity.failedChats).toEqual([
    { id: "huge", title: undefined, error: expect.stringContaining("too large to sync") },
  ]);
  vi.mocked(api.deleteChat).mockResolvedValue();
  await sync.deleteChat("huge");
  await vi.waitFor(() => expect(activity.failedChats).toEqual([]));
});

it("flushes only announced chats between full scans", async () => {
  await stashPendingTarget({ ...chat(), id: "a" });
  await stashPendingTarget({ ...chat(), id: "b" });
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.flushPending();
  const reads: string[] = [];
  memory.beforeRead = async (path) => {
    reads.push(path);
  };
  await stashPendingTarget({ ...chat(), id: "a", title: "edited" });
  await sync.flushPending();
  expect(reads.some((path) => path.startsWith("chats/a/"))).toBe(true);
  expect(reads.some((path) => path.startsWith("chats/b/"))).toBe(false);
});

it("does not immediately re-flush a chat whose outbox changed without an announcement", async () => {
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.flushPending();
  const stored = await extractChatBlobs(chat());
  vi.mocked(api.appendEvents).mockImplementationOnce(async (_id, seq, events) => {
    memory.put("chats/chat/target.json", JSON.stringify({ ...stored, title: "unannounced" }));
    return { newSeq: seq + events.length };
  });
  await sync.saveChat(chat());
  await vi.waitFor(() => expect(api.appendEvents).toHaveBeenCalledOnce());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(api.appendEvents).toHaveBeenCalledOnce();
  expect(await readJson("chats/chat/target.json")).toMatchObject({ title: "unannounced" });
});

it("retries only the chat whose batch append conflicted", async () => {
  await stashPendingTarget({ ...chat(), id: "chat-conflict" });
  await stashPendingTarget({ ...chat(), id: "chat-ready" });
  vi.mocked(api.appendChatBatch).mockImplementation(async (writes) =>
    writes.map(({ id, events }) => (id === "chat-conflict" ? null : { newSeq: events.length })),
  );
  const sync = await ChatSync.create({ userId: "alice", accountId: "alice", dek: await generateStoreKey() });
  await sync.flushPending();

  expect(api.appendChatBatch).toHaveBeenCalledOnce();
  expect(api.appendEvents).toHaveBeenCalledExactlyOnceWith("chat-conflict", 0, expect.any(Array));
  expect((await readJson<{ heads: Record<string, number> }>("_sync/state.json"))?.heads).toEqual({
    "chat-conflict": 1,
    "chat-ready": 1,
  });
});

it("expires an incoming old backup without reviving its chat", async () => {
  const dek = await generateStoreKey();
  const old = { ...chat(), updated: new Date("2000-01-01") };
  const frame = await encryptEvent(
    dek,
    {
      body: diffChat(null, await extractChatBlobs(old)),
    },
    "user",
    old.id,
    1,
  );
  vi.mocked(api.listChats).mockResolvedValue([{ id: old.id, headSeq: 1, updated: "2000-01-01" }]);
  vi.mocked(api.readEvents).mockResolvedValue([{ seq: 1, id: "event", frame }]);
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek, retentionDays: 1 });
  expect(await sync.pull()).toEqual([]);
  expect(await readLocalChat(old.id, false)).toBeUndefined();
  await vi.waitFor(() => expect(api.deleteChat).toHaveBeenCalledWith(old.id, 1));
});

it("preserves and backs up a native edit made without an outbox before retention", async () => {
  const dek = await generateStoreKey();
  const old = { ...chat(), updated: new Date("2000-01-01") };
  const frame = await encryptEvent(dek, { body: diffChat(null, await extractChatBlobs(old)) }, "user", old.id, 1);
  vi.mocked(api.listChats).mockResolvedValue([{ id: old.id, headSeq: 1, updated: "2000-01-01" }]);
  vi.mocked(api.readEvents).mockResolvedValue([{ seq: 1, id: "old", frame }]);
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek, retentionDays: 1 });
  await (await ChatSync.create({ userId: "user", accountId: "user", dek })).pull();
  // Metadata-only native changes can preserve the chat's original updated date.
  const edited = { ...old, title: "New native edit" };
  await writeJson("chats/chat/chat.json", await extractChatBlobs(edited));

  expect(await sync.pull()).toMatchObject([{ title: edited.title }]);
  expect(api.deleteChat).not.toHaveBeenCalled();
  await sync.flushPending();
  expect((await readChatHistory(old.id))?.chat).toMatchObject({ title: edited.title });
});

it.each(["update", "deletion", "omission"])("keeps a native edit while handling a remote %s", async (change) => {
  const dek = await generateStoreKey();
  const first = await extractChatBlobs(chat());
  const frame = await encryptEvent(dek, { body: diffChat(null, first) }, "user", first.id, 1);
  vi.mocked(api.listChats).mockResolvedValue([{ id: first.id, headSeq: 1, updated: "2026-01-02" }]);
  vi.mocked(api.readEvents).mockResolvedValue([{ seq: 1, id: "first", frame }]);
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await sync.pull();
  const native = { ...first, title: "Native edit made without an outbox" };
  await writeJson("chats/chat/chat.json", native);
  vi.mocked(api.listChats).mockResolvedValue(
    change === "omission" ? [] : [{ id: first.id, headSeq: 2, updated: "2026-01-03", deleted: change === "deletion" }],
  );
  if (change === "update") {
    const remote = { ...first, title: "Remote edit" };
    const frame = await encryptEvent(dek, { body: diffChat(first, remote) }, "user", first.id, 2);
    vi.mocked(api.readEvents).mockResolvedValue([{ seq: 2, id: "second", frame }]);
  }

  expect(await sync.pull()).toMatchObject([{ title: native.title }]);
  expect(await readJson("chats/chat/target.json")).toMatchObject({ title: native.title });
});

it("retention preserves a draft whose attachment exists only on this device", async () => {
  const dek = await generateStoreKey();
  const old = { ...chat(), updated: new Date("2000-01-01") };
  const frame = await encryptEvent(dek, { body: diffChat(null, await extractChatBlobs(old)) }, "user", old.id, 1);
  vi.mocked(api.listChats).mockResolvedValue([{ id: old.id, headSeq: 1, updated: "2000-01-01" }]);
  vi.mocked(api.readEvents).mockResolvedValue([{ seq: 1, id: "old", frame }]);
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek, retentionDays: 1 });
  const attachment = "drafts/chat-chat/files/local.csv";
  await writeText(attachment, "unique unsent file");

  expect(await sync.pull()).toMatchObject([{ id: old.id }]);
  expect(await readText(attachment)).toBe("unique unsent file");
  expect(api.deleteChat).not.toHaveBeenCalled();
});

it("preserves an expired local baseline when its newer remote version cannot be downloaded", async () => {
  const dek = await generateStoreKey();
  const old = { ...chat(), updated: new Date("2000-01-01") };
  const frame = await encryptEvent(dek, { body: diffChat(null, await extractChatBlobs(old)) }, "user", "chat", 1);
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 1, updated: "2000-01-01" }]);
  vi.mocked(api.readEvents).mockResolvedValue([{ seq: 1, id: "old", frame }]);
  await (await ChatSync.create({ userId: "user", accountId: "user", dek })).pull();
  await writeJson("drafts/chat-chat/draft.json", { content: "keep draft" });
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek, retentionDays: 30 });
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 2, updated: new Date().toISOString() }]);
  vi.mocked(api.readEvents).mockRejectedValue(new Error("temporary download failure"));
  await expect(sync.pull()).rejects.toThrow("temporary download failure");
  await sync.flushPending();
  expect(api.deleteChat).not.toHaveBeenCalled();
  expect(await readLocalChat("chat", false)).toBeDefined();
  expect(await readJson("drafts/chat-chat/draft.json")).toEqual({ content: "keep draft" });
  expect(await readJson("_sync/deletes/u-user/chat.json")).toBeUndefined();
});

it("does not expire a newer confirmed version hidden by an older pending target", async () => {
  const dek = await generateStoreKey();
  const current = { ...chat(), updated: new Date() };
  const frame = await encryptEvent(dek, { body: diffChat(null, await extractChatBlobs(current)) }, "user", "chat", 1);
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 1, updated: current.updated.toISOString() }]);
  vi.mocked(api.readEvents).mockResolvedValue([{ seq: 1, id: "current", frame }]);
  await (await ChatSync.create({ userId: "user", accountId: "user", dek })).pull();
  await stashPendingTarget({ ...current, updated: new Date("2000-01-01") });
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek, retentionDays: 30 });
  await sync.pull();
  expect(await readLocalChat("chat", false)).toBeDefined();
  expect(api.deleteChat).not.toHaveBeenCalled();
});

it("keeps an unsynced edit even when both saved dates are past the retention cutoff", async () => {
  const dek = await generateStoreKey();
  const old = { ...chat(), updated: new Date("2000-01-01") };
  const frame = await encryptEvent(dek, { body: diffChat(null, await extractChatBlobs(old)) }, "user", old.id, 1);
  vi.mocked(api.listChats).mockResolvedValue([{ id: old.id, headSeq: 1, updated: "2000-01-01" }]);
  vi.mocked(api.readEvents).mockResolvedValue([{ seq: 1, id: "old", frame }]);
  await (await ChatSync.create({ userId: "user", accountId: "user", dek })).pull();
  await stashPendingTarget({ ...old, title: "Edited offline without changing the chat date" });

  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek, retentionDays: 30 });
  expect(await sync.pull()).toMatchObject([{ id: old.id, title: "Edited offline without changing the chat date" }]);
  expect(await readJson(`chats/${old.id}/target.json`)).toMatchObject({
    title: "Edited offline without changing the chat date",
  });
  expect(api.deleteChat).not.toHaveBeenCalled();
});

it.each(["new", "edited"])("defers chat retention while a %s workspace file is unbacked", async (change) => {
  memory.tickMtimes = true;
  const dek = await generateStoreKey();
  const old = { ...chat(), updated: new Date("2000-01-01") };
  const frame = await encryptEvent(dek, { body: diffChat(null, await extractChatBlobs(old)) }, "user", old.id, 1);
  vi.mocked(api.listChats).mockResolvedValue([{ id: old.id, headSeq: 1, updated: "2000-01-01" }]);
  vi.mocked(api.readEvents).mockResolvedValue([{ seq: 1, id: "old", frame }]);
  const device = { userId: "user", accountId: "user", dek };
  await (await ChatSync.create(device)).pull();
  const artifact = "chats/chat/artifacts/notes.txt";
  const confirmFile = async () => {
    const snapshot = (await opfs.readBlob(artifact))!;
    await writeJson("_sync/files.json", {
      userId: "user",
      entries: {
        [artifact]: { id: "notes", etag: "etag", mtime: snapshot.lastModified, digest: await fileDigest(snapshot) },
      },
    });
  };

  if (change === "edited") {
    await writeText(artifact, "Previously backed-up notes");
    await confirmFile();
  }
  await writeText(artifact, "Only local copy of these notes");

  const sync = await ChatSync.create({ ...device, retentionDays: 30 });
  expect(await sync.pull()).toMatchObject([{ id: old.id }]);
  expect(await readText(artifact)).toBe("Only local copy of these notes");
  expect(await readJson("_sync/deletes/u-user/chat.json")).toBeUndefined();
  expect(api.deleteChat).not.toHaveBeenCalled();

  await confirmFile();
  memory.beforeWrite = async (path) => {
    if (path === "_sync/deletes/u-user/chat.json") {
      expect(await readText(artifact)).toBe("Only local copy of these notes");
    }
  };
  expect(await sync.pull()).toEqual([]);
  expect(await readText(artifact)).toBeUndefined();
  await vi.waitFor(() => expect(api.deleteChat).toHaveBeenCalledWith(old.id, 1));
});

it("cancels a stale offline deletion and restores the other device's newer work", async () => {
  const dek = await generateStoreKey();
  const original = chat();
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await sync.saveChat(original);
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  const first = vi.mocked(api.appendEvents).mock.calls[0][2][0].frame;
  vi.mocked(api.deleteChat).mockRejectedValue(new Error("offline"));
  await sync.deleteChat("chat");
  await vi.waitFor(() => expect(api.deleteChat).toHaveBeenCalledWith("chat", 1));
  expect(await readJson("_sync/deletes/u-user/chat.json")).toMatchObject({ expectedSeq: 1 });
  vi.mocked(api.deleteChat).mockRejectedValue(new api.ServerError(412, "newer remote edit"));
  const fresh = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await fresh.flushPending();
  expect(await readJson("_sync/deletes/u-user/chat.json")).toBeUndefined();
  // The chat comes back, so its workspace files must be restored, not deleted.
  expect(await readJson("_sync/keep-files/u-user/chat.json")).toMatchObject({ id: "chat" });
  const updated = { ...original, title: "other device's work", updated: new Date() };
  const second = await encryptEvent(
    dek,
    {
      body: diffChat(await extractChatBlobs(original), await extractChatBlobs(updated)),
    },
    "user",
    "chat",
    2,
  );
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 2, updated: updated.updated.toISOString() }]);
  vi.mocked(api.readEvents).mockResolvedValue([
    { seq: 1, id: "first", frame: first },
    { seq: 2, id: "second", frame: second },
  ]);
  expect(await fresh.pull()).toMatchObject([{ title: "other device's work" }]);
});

it.each([409, 503])("retains a deletion journal after a transient server failure (%s)", async (status) => {
  await stashPendingDeletion("chat", "user");
  vi.mocked(api.deleteChat).mockRejectedValue(new api.ServerError(status, "retry backup request"));
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.flushPending();
  expect(await readJson("_sync/deletes/u-user/chat.json")).toMatchObject({ id: "chat", expectedSeq: 0 });
});

it("recreates a deleted log above its tombstone and updates a device that missed the deletion", async () => {
  const dek = await generateStoreKey();
  const original = chat();
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await sync.saveChat(original);
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  const staleDevice = new Map(memory.files);
  const release = beginChatBackupPause("chat");
  try {
    await sync.saveChat({ ...original, title: "offline work survives" });
    vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 2, deleted: true, updated: "2026-01-03" }]);
    expect(await sync.pull()).toMatchObject([{ title: "offline work survives" }]);
    expect(await readJson("_sync/state.json")).toMatchObject({ tombstones: { chat: 2 }, heads: {} });
    expect(await readJson("_sync/keep-files/u-user/chat.json")).toMatchObject({ id: "chat" });
  } finally {
    await finishChatBackupPause(release);
  }
  // The tombstone cursor and pending target must also survive a page reload.
  vi.mocked(api.appendEvents).mockClear();
  const reloaded = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await reloaded.flushPending();
  expect(api.appendEvents).toHaveBeenCalledWith("chat", 2, expect.any(Array));
  const recreated = vi.mocked(api.appendEvents).mock.calls[0][2][0];
  expect(await decryptEvent(dek, recreated.frame, "user", "chat", 3)).toMatchObject({
    body: [{ type: "init" }, { title: "offline work survives" }, { type: "message" }],
  });
  // A third device kept its old head and never saw the tombstone.
  memory.reset();
  for (const [path, blob] of staleDevice) memory.put(path, blob);
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 3, updated: "2026-01-04" }]);
  vi.mocked(api.readEvents).mockResolvedValue([{ seq: 3, ...recreated }]);
  const third = await ChatSync.create({ userId: "user", accountId: "user", dek });
  expect(await third.pull()).toMatchObject([{ title: "offline work survives", messages: original.messages }]);
  expect(await readJson("_sync/state.json")).toMatchObject({ heads: { chat: 3 }, tombstones: {} });
});

it("adopts a tombstone after an append conflict without an intervening pull", async () => {
  const dek = await generateStoreKey();
  await stashPendingTarget(chat());
  vi.mocked(api.appendEvents)
    .mockResolvedValueOnce(null)
    .mockImplementation(async (_id, seq, events) => ({ newSeq: seq + events.length }));
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 8, deleted: true, updated: "2026-01-04" }]);
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await sync.flushPending();
  expect(api.appendEvents).toHaveBeenNthCalledWith(1, "chat", 0, expect.any(Array));
  expect(api.appendEvents).toHaveBeenNthCalledWith(2, "chat", 8, expect.any(Array));
  expect(await readJson("chats/chat/target.json")).toBeUndefined();
  expect(await readJson("_sync/state.json")).toMatchObject({ heads: { chat: 9 }, tombstones: {} });
});

it("completes a root backup overlapping chat deletion without reversing collection and target locks", async () => {
  let watching = false;
  let draftsLocked!: () => void;
  const exportingHasDrafts = new Promise<void>((resolve) => {
    draftsLocked = resolve;
  });
  stubWebLocks((name) => {
    if (watching && name === "wingman:collection:drafts") draftsLocked();
  });
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.saveChat(chat());
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  let finishDeletion!: () => void;
  let deletionStarted!: () => void;
  const deletingHasTarget = new Promise<void>((resolve) => {
    deletionStarted = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    finishDeletion = resolve;
  });
  memory.beforeWrite = async (path) => {
    if (path === "_sync/deletes/u-user/chat.json") {
      deletionStarted();
      await blocked;
    }
  };
  const deleting = sync.deleteChat("chat");
  await deletingHasTarget;
  watching = true;
  const exporting = exportFolderAsZip("/");
  await exportingHasDrafts;
  finishDeletion();
  await Promise.all([deleting, exporting]);
  expect(await readLocalChat("chat", false)).toBeUndefined();
});

it("picks up another locally committed chat while an earlier upload is in flight", async () => {
  stubWebLocks();
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  let release!: () => void;
  vi.mocked(api.appendEvents).mockImplementationOnce(async (_id, seq, events) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { newSeq: seq + events.length };
  });
  await stashPendingTarget({ ...chat(), id: "first" });
  const posting = sync.flushPending();
  await vi.waitFor(() => expect(release).toBeDefined());
  await stashPendingTarget({ ...chat(), id: "second" });
  await sync.flushPending();
  release();
  await posting;
  await vi.waitFor(async () => {
    expect(await readJson("chats/second/target.json")).toBeUndefined();
    expect(api.appendEvents).toHaveBeenCalledWith("second", 0, expect.any(Array));
  });
});

it("reports completed chats during initial backup and clears progress afterwards", async () => {
  for (const id of ["first", "second"]) {
    await writeJson(`chats/${id}/chat.json`, await extractChatBlobs({ ...chat(), id }));
  }
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  const activity: SyncActivity[] = [];
  sync.subscribeActivity((value) => activity.push(value));
  await sync.flushPending();
  expect(
    activity.some((a) => a.progress.some((p) => p.direction === "backup" && p.total === 2 && p.completed === 0)),
  ).toBe(true);
  expect(
    activity.some((a) => a.progress.some((p) => p.direction === "backup" && p.total === 2 && p.completed === 1)),
  ).toBe(true);
  expect(activity.at(-1)).toMatchObject({ syncing: false, progress: [], pendingCount: 0 });
});

it("reports restored chats and clears progress when a remote read fails", async () => {
  const dek = await generateStoreKey();
  const frame = await encryptEvent(
    dek,
    { body: [{ type: "init", id: "first", created: "2026-01-01", model: null }] },
    "user",
    "first",
    1,
  );
  vi.mocked(api.listChats).mockResolvedValue([
    { id: "first", headSeq: 1, updated: "2026-01-01" },
    { id: "second", headSeq: 1, updated: "2026-01-01" },
  ]);
  let fail!: (reason: Error) => void;
  vi.mocked(api.readEvents).mockImplementation(async (id) =>
    id === "first"
      ? [{ id: "event", seq: 1, frame }]
      : new Promise((_, reject) => {
          fail = reject;
        }),
  );
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  const activity: SyncActivity[] = [];
  sync.subscribeActivity((value) => activity.push(value));
  const pull = sync.pull();
  await vi.waitFor(() =>
    expect(
      activity.some((a) => a.progress.some((p) => p.direction === "restore" && p.total === 2 && p.completed === 1)),
    ).toBe(true),
  );
  fail(new Error("download interrupted"));
  await expect(pull).rejects.toThrow("download interrupted");
  expect(activity.at(-1)).toMatchObject({ syncing: false, progress: [], lastError: "download interrupted" });
});

it("includes chats saved locally while a pull was listing the backup", async () => {
  stubWebLocks();
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  let release!: () => void;
  vi.mocked(api.listChats).mockImplementation(
    () =>
      new Promise((resolve) => {
        release = () => resolve([]);
      }),
  );
  const pull = sync.pull();
  await vi.waitFor(() => expect(release).toBeDefined());
  const sent = { ...chat(), id: "sent" };
  await stashPendingTarget(sent);
  release();
  expect(await pull).toMatchObject([sent]);
});

it("resets backup baselines while preserving chats, pending edits, attachments, and workspace files", async () => {
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  const value = chat();
  await sync.saveChat(value);
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  await writeText("chats/chat/blobs/attachment", "local attachment");
  await writeText("agents/local/AGENTS.md", "local file");
  await writeJson("_sync/upload-key.json", { publicKey: "old key" });
  await writeJson("_sync/files.json", { entries: { old: {} } });
  await resetLocalBackupState();
  expect(await readLocalChat("chat", false)).toMatchObject(value);
  expect(await readText("chats/chat/history.jsonl")).toBeUndefined();
  expect(await readText("chats/chat/blobs/attachment")).toBe("local attachment");
  expect(await readText("agents/local/AGENTS.md")).toBe("local file");
  expect(await readJson("_sync/upload-key.json")).toBeUndefined();
  expect(await readJson("_sync/files.json")).toBeUndefined();
  vi.mocked(api.appendEvents).mockClear();
  const fresh = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await fresh.flushPending();
  expect(api.appendEvents).toHaveBeenCalledWith("chat", 0, expect.any(Array));
});

it("saves and reloads the native transcript, resume pointer and metadata through the encrypted log", async () => {
  const dek = await generateStoreKey();
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  const value = chat();
  value.projectId = "project";
  value.agentId = "agent";
  await sync.saveChat(value);
  await vi.waitFor(async () => {
    expect(api.appendEvents).toHaveBeenCalledOnce();
    expect(await readJson("chats/chat/target.json")).toBeUndefined();
  });
  expect(await readLocalChat("chat", false)).toMatchObject(value);
  const fresh = await ChatSync.create({ userId: "user", accountId: "user", dek });
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 1, updated: "2026-01-02" }]);
  expect(await fresh.pull()).toMatchObject([value]);
});

for (const reload of [false, true]) {
  it.each(["_sync/state.json", "chats/chat/chat.json", "chats/index.json"])(
    `recovers a downloaded delta exactly once after a failed %s write ${reload ? "and reload" : "on retry"}`,
    async (failedPath) => {
      const dek = await generateStoreKey();
      const original = await extractChatBlobs(chat());
      const updated = { ...original, title: "remote update", messages: [...original.messages, userMessage("two")] };
      const first = await encryptEvent(dek, { body: diffChat(null, original) }, "user", "chat", 1);
      const second = await encryptEvent(dek, { body: diffChat(original, updated) }, "user", "chat", 2);
      vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 1, updated: "2026-01-02" }]);
      vi.mocked(api.readEvents).mockResolvedValue([{ seq: 1, id: "first", frame: first }]);
      const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
      await sync.pull();

      vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 2, updated: "2026-01-02" }]);
      vi.mocked(api.readEvents).mockResolvedValue([{ seq: 2, id: "second", frame: second }]);
      memory.beforeWrite = async (path) => {
        if (path === failedPath) throw new Error("disk failure");
      };
      await expect(sync.pull()).rejects.toThrow("disk failure");
      memory.beforeWrite = undefined;

      const fresh = reload ? await ChatSync.create({ userId: "user", accountId: "user", dek }) : sync;
      expect(await fresh.pull()).toMatchObject([{ title: updated.title, messages: updated.messages }]);
      expect((await readLocalChat("chat", false))?.messages).toHaveLength(2);
      expect(await readJson("_sync/state.json")).toMatchObject({ heads: { chat: 2 } });
      expect(await opfs.readIndex("chats")).toMatchObject([{ id: "chat", title: updated.title }]);
    },
  );
}

it("reads older histories whose final message is larger than the checkpoint read window", async () => {
  const value = { ...chat(), messages: [userMessage("large older message ".repeat(1000))] };
  const entries = diffChat(null, await extractChatBlobs(value));
  await writeText("chats/chat/history.jsonl", encodeLines(entries));
  await writeJson("_sync/state.json", { userId: "user", heads: { chat: 1 } });
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 1, updated: "2026-01-02" }]);
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  expect(await sync.pull()).toMatchObject([value]);
  expect(await readLocalChat("chat", false)).toMatchObject(value);
});

it("recovers an acknowledged upload after its checkpoint cache fails without appending the message twice", async () => {
  const dek = await generateStoreKey();
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await stashPendingTarget(chat());
  await sync.flushPending();
  const updated = { ...chat(), messages: [...chat().messages, userMessage("two")] };
  await stashPendingTarget(updated);
  memory.beforeWrite = async (path) => {
    if (path === "_sync/state.json") throw new Error("disk failure");
  };
  await sync.flushPending();
  expect(await readJson("chats/chat/target.json")).toBeDefined();
  memory.beforeWrite = undefined;
  const fresh = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await fresh.flushPending();
  expect(api.appendEvents).toHaveBeenCalledTimes(2);
  expect((await readLocalChat("chat", false))?.messages).toEqual(updated.messages);
  expect(await readJson("chats/chat/target.json")).toBeUndefined();
});

it("promotes a flat local chat into the backup outbox and keeps its original bytes recoverable", async () => {
  const value = chat();
  const stored = await extractChatBlobs(value);
  memory.put("chats/chat.json", JSON.stringify(stored));
  await opfs.upsertIndexEntry("chats", { id: "chat", updated: "2026-01-02" });
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  expect(await readLocalChat("chat", false)).toMatchObject(value);
  expect(await readText("chats/chat/chat.legacy.json")).toBe(JSON.stringify(stored));
  expect(await readText("chats/chat.json")).toBeUndefined();
  await sync.flushPending();
  expect(api.appendEvents).toHaveBeenCalledWith("chat", 0, expect.any(Array));
});

it("keeps a pending edit when promoting a local-only chat", async () => {
  const stored = await extractChatBlobs(chat());
  memory.put("chats/chat/chat.json", JSON.stringify({ ...stored, title: "older" }));
  memory.put("chats/chat/target.json", JSON.stringify({ ...stored, title: "pending" }));
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  expect(await sync.pull()).toMatchObject([{ title: "pending", resume: chat().resume }]);
  expect(await readLocalMirror(false)).toMatchObject([{ title: "pending" }]);
});

it("keeps local chat deletion available before backup protection setup", async () => {
  memory.put("chats/chat/chat.json", JSON.stringify(await extractChatBlobs(chat())));
  await stashPendingDeletion("chat", "user");
  expect(await readLocalChat("chat")).toBeUndefined();
  expect(await readJson("_sync/deletes/u-user/chat.json")).toMatchObject({ id: "chat", token: expect.any(String) });
  expect(api.appendEvents).not.toHaveBeenCalled();
  expect(api.deleteChat).not.toHaveBeenCalled();
});

it("journals offline deletions under the persisted owner when session initialization fails", async () => {
  memory.put("chats/chat/chat.json", JSON.stringify(await extractChatBlobs(chat())));
  await writeJson("_sync/state.json", { userId: "user", heads: { chat: 1 } });
  await stashPendingDeletion("chat");
  expect(await readLocalChat("chat")).toBeUndefined();
  expect(await readJson("_sync/state.json")).toMatchObject({
    userId: "user",
    heads: {},
  });
  expect(await readJson("_sync/deletes/u-user/chat.json")).toMatchObject({ id: "chat", token: expect.any(String) });
});

it("deletes a never-synced local chat without inventing an account owner", async () => {
  memory.put("chats/chat/chat.json", JSON.stringify(await extractChatBlobs(chat())));
  await stashPendingDeletion("chat");
  expect(await readLocalChat("chat")).toBeUndefined();
  expect(await readJson("_sync/state.json")).toBeUndefined();
});

it("retains deletions made by stale tabs offline for a later session", async () => {
  const dek = await generateStoreKey();
  const first = await ChatSync.create({ userId: "user", accountId: "user", dek });
  const second = await ChatSync.create({ userId: "user", accountId: "user", dek });
  vi.mocked(api.deleteChat).mockRejectedValue(new Error("offline"));
  await first.deleteChat("first");
  await second.deleteChat("second");
  await vi.waitFor(async () => {
    expect(await readJson("_sync/deletes/u-user/first.json")).toBeDefined();
    expect(await readJson("_sync/deletes/u-user/second.json")).toBeDefined();
  });
  vi.mocked(api.deleteChat).mockResolvedValue(undefined);
  const fresh = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await fresh.flushPending();
  expect(api.deleteChat).toHaveBeenCalledWith("first", 0);
  expect(api.deleteChat).toHaveBeenCalledWith("second", 0);
  expect(await readJson("_sync/deletes/u-user/first.json")).toBeUndefined();
  expect(await readJson("_sync/deletes/u-user/second.json")).toBeUndefined();
});

it("journals concurrent deletions with a shared backup lock", async () => {
  stubWebLocks();
  await Promise.all([stashPendingDeletion("first", "user"), stashPendingDeletion("second", "user")]);
  expect(await readJson("_sync/deletes/u-user/first.json")).toMatchObject({ id: "first" });
  expect(await readJson("_sync/deletes/u-user/second.json")).toMatchObject({ id: "second" });
});

it("keeps a replacement deletion when an earlier request is acknowledged", async () => {
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await stashPendingDeletion("chat", "user");
  let release!: () => void;
  vi.mocked(api.deleteChat)
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    )
    .mockRejectedValue(new Error("offline"));
  const flushing = sync.flushPending();
  await vi.waitFor(() => expect(release).toBeDefined());
  const old = await readJson<{ token: string }>("_sync/deletes/u-user/chat.json");
  await writeJson("_sync/deletes/u-user/chat.json", { id: "chat", token: "replacement" });
  const replacement = await readJson<{ token: string }>("_sync/deletes/u-user/chat.json");
  expect(replacement?.token).not.toBe(old?.token);
  release();
  await flushing;
  expect(await readJson("_sync/deletes/u-user/chat.json")).toEqual(replacement);
});

it("keeps streaming snapshots local and uploads only the final transcript after request completion", async () => {
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  const release = beginChatBackupPause("chat");
  try {
    for (const text of ["one", "one two", "one two three"]) {
      await sync.saveChat({ ...chat(), messages: [userMessage(text)] });
      await sync.flushPending(); // periodic/manual flushes must also respect the active stream.
    }
    expect(api.appendEvents).not.toHaveBeenCalled();
    expect((await readLocalChat("chat", false))?.messages[0].parts[0]).toMatchObject({ content: "one two three" });
  } finally {
    await finishChatBackupPause(release);
  }
  await sync.flushPending();
  expect(api.appendEvents).toHaveBeenCalledOnce();
});

it("defers an upload if streaming starts while event encryption is still pending", async () => {
  const cryptoModule = await import("./crypto");
  const encrypt = cryptoModule.encryptEvent;
  let release: (() => void) | undefined;
  const spy = vi.spyOn(cryptoModule, "encryptEvent").mockImplementationOnce(async (...args) => {
    release = beginChatBackupPause("chat");
    return encrypt(...args);
  });
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  let syncing = false;
  const unsubscribe = sync.subscribeActivity((activity) => {
    syncing = activity.syncing;
  });
  try {
    await sync.saveChat(chat());
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalled();
      expect(syncing).toBe(false);
    });
    expect(api.appendEvents).not.toHaveBeenCalled();
    expect(await readJson("chats/chat/target.json")).toBeDefined();
  } finally {
    spy.mockRestore();
    unsubscribe();
    if (release) await finishChatBackupPause(release);
  }
  await sync.flushPending();
  expect(api.appendEvents).toHaveBeenCalledOnce();
});

it("preserves offline edits and attachments when another device deletes the server chat", async () => {
  const dek = await generateStoreKey();
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await sync.saveChat(chat());
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  memory.put("chats/chat/blobs/attachment.bin", "local attachment");
  const release = beginChatBackupPause("chat");
  try {
    await sync.saveChat({ ...chat(), title: "offline edit" });
    expect(await sync.pull()).toMatchObject([{ title: "offline edit" }]);
    expect(await readText("chats/chat/history.jsonl")).toBeUndefined();
    expect(await readText("chats/chat/blobs/attachment.bin")).toBe("local attachment");
    expect(await readJson("_sync/state.json")).toMatchObject({ heads: {} });
  } finally {
    await finishChatBackupPause(release);
  }
  // Pending data must also survive a reload before it reaches the server.
  const fresh = await ChatSync.create({ userId: "user", accountId: "user", dek });
  vi.mocked(api.appendEvents).mockClear();
  await fresh.flushPending();
  expect(api.appendEvents).toHaveBeenCalledWith("chat", 0, expect.any(Array));
  const posted = vi.mocked(api.appendEvents).mock.calls[0][2][0];
  expect(await decryptEvent(dek, posted.frame, "user", "chat", 1)).toMatchObject({
    body: [{ type: "init" }, { title: "offline edit" }, { type: "message" }],
  });
});

it("applies remote deletion to an unchanged local chat and its backed-up artifact", async () => {
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.saveChat(chat());
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  const artifact = "chats/chat/artifacts/notes.txt";
  await writeText(artifact, "Backed-up notes");
  await writeJson("_sync/files.json", {
    userId: "user",
    entries: {
      [artifact]: {
        id: "notes",
        etag: "confirmed",
        mtime: (await opfs.readFileMetadata(artifact))?.lastModified,
        digest: await fileDigest(new Blob(["Backed-up notes"])),
      },
    },
  });
  vi.mocked(api.appendEvents).mockClear();
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 2, deleted: true, updated: "2026-01-03" }]);
  expect(await sync.pull()).toEqual([]);
  expect(await readLocalChat("chat")).toBeUndefined();
  expect(await readText(artifact)).toBeUndefined();
  await sync.flushPending();
  expect(api.appendEvents).not.toHaveBeenCalled();
});

it("applies remote deletion when the local chat record is unreadable", async () => {
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.saveChat(chat());
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  await writeJson("chats/chat/chat.json", { id: "chat", version: 2, messages: "unreadable" });
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 2, deleted: true, updated: "2026-01-03" }]);
  expect(await sync.pull()).toEqual([]);
  expect(await readJson("chats/chat/chat.json")).toBeUndefined();
});

it("keeps unbacked documents of a remotely deleted chat without a local record", async () => {
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.saveChat(chat());
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  await opfs.deleteFile("chats/chat/chat.json");
  await writeText("chats/chat/artifacts/notes.txt", "Unbacked notes");
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 2, deleted: true, updated: "2026-01-03" }]);
  const chats = await sync.pull();
  expect(chats).toHaveLength(1);
  expect(await readText("chats/chat/artifacts/notes.txt")).toBe("Unbacked notes");
  expect(await readJson("chats/chat/target.json")).toBeDefined();
});

it("re-uploads an unchanged local chat missing from the backup listing", async () => {
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.saveChat(chat());
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  vi.mocked(api.appendEvents).mockClear();
  expect(await sync.pull()).toMatchObject([{ id: "chat" }]);
  expect(await readLocalChat("chat")).toMatchObject({ id: "chat" });
  await sync.flushPending();
  expect(api.appendEvents).toHaveBeenCalledWith("chat", 0, expect.any(Array));
});

it("recovers a pending target after a crash between history deletion and baseline persistence", async () => {
  const value = { ...chat(), title: "durable offline edit" };
  memory.put("chats/chat/target.json", JSON.stringify(await extractChatBlobs(value)));
  await writeJson("_sync/state.json", {
    userId: "user",
    heads: { chat: 17 },
    entriesSinceCompact: { chat: 100 },
  });
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.flushPending();
  expect(api.appendEvents).toHaveBeenCalledWith("chat", 0, expect.any(Array));
  expect((await readLocalChat("chat", false))?.title).toBe("durable offline edit");
});

it("waits for a pending target to become durable before applying remote deletion", async () => {
  // Browser backup operations hold shared reset locks and may run concurrently.
  stubWebLocks();
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.saveChat(chat());
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  const release = beginChatBackupPause("chat");
  let unblockWrite!: () => void;
  let writeStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    writeStarted = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    unblockWrite = resolve;
  });
  memory.beforeWrite = async (path) => {
    if (path !== "chats/chat/target.json") return;
    writeStarted();
    await blocked;
  };
  try {
    const saving = sync.saveChat({ ...chat(), title: "pending write" });
    await started;
    const pulling = sync.pull();
    // The old log remains until the replacement target commits.
    expect(await readText("chats/chat/history.jsonl")).toBeDefined();
    unblockWrite();
    await saving;
    expect(await pulling).toMatchObject([{ title: "pending write" }]);
    expect(await readJson("chats/chat/target.json")).toMatchObject({ title: "pending write" });
    expect(await readText("chats/chat/history.jsonl")).toBeUndefined();
  } finally {
    unblockWrite();
    memory.beforeWrite = undefined;
    await finishChatBackupPause(release);
  }
});

it("finishes an active upload before a local storage deletion without resurrecting its mirror", async () => {
  stubWebLocks();
  let finishAppend!: () => void;
  let appendStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    appendStarted = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    finishAppend = resolve;
  });
  vi.mocked(api.appendEvents).mockImplementationOnce(async (_id, seq, events) => {
    appendStarted();
    await blocked;
    return { newSeq: seq + events.length };
  });
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.saveChat(chat());
  await started;
  const deleting = stashPendingDeletion("chat", "user");
  try {
    expect(await readJson("chats/chat/target.json")).toBeDefined();
    finishAppend();
    await deleting;
    await sync.flushPending();
    await vi.waitFor(() => expect(api.deleteChat).toHaveBeenCalledWith("chat", 1));
    expect(await readLocalChat("chat")).toBeUndefined();
    expect(await readLocalMirror(false)).toEqual([]);
    expect(await readJson("_sync/state.json")).toMatchObject({ heads: {} });
  } finally {
    finishAppend();
  }
});

it.each(["missing", "corrupt", "network"])(
  "retries a %s attachment without advancing the restored chat head",
  async (failure) => {
    const dek = await generateStoreKey();
    const value = { ...chat(), messages: [userMessage([mediaFromDataUrl("data:image/png;base64,YWJj")])] };
    const stored = await extractChatBlobs(value);
    const [blobId] = collectChatBlobIds(stored);
    const frame = await encryptEvent(dek, { body: diffChat(null, stored) }, "user", "chat", 1);
    memory.reset(); // Fresh device has neither the manifest nor its attachment.
    vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 1, updated: "2026-01-02" }]);
    vi.mocked(api.readEvents).mockResolvedValue([{ id: "event", seq: 1, frame }]);
    if (failure === "network") vi.mocked(api.getBlob).mockRejectedValue(new Error("download interrupted"));
    else vi.mocked(api.getBlob).mockResolvedValue(failure === "missing" ? null : new Uint8Array([1, 2, 3]));
    const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
    await expect(sync.pull()).rejects.toThrow();
    expect(await readText("chats/chat/history.jsonl")).toBeUndefined();
    expect((await readJson<{ heads: Record<string, number> }>("_sync/state.json"))?.heads.chat).toBeUndefined();
    vi.mocked(api.getBlob).mockResolvedValue(await encryptBlob(dek, new TextEncoder().encode("abc"), "user", blobId));
    expect(await sync.pull()).toMatchObject([{ id: "chat" }]);
    expect(await readText(`chats/chat/blobs/${blobId}.bin`)).toBe("abc");
    expect(api.readEvents).toHaveBeenLastCalledWith("chat", 0);
    expect(await readJson("_sync/state.json")).toMatchObject({ heads: { chat: 1 } });
  },
);

it("keeps a chat pending when a referenced attachment is missing locally and remotely", async () => {
  const value = { ...chat(), messages: [userMessage([mediaFromDataUrl("data:image/png;base64,YWJj")])] };
  const stored = await extractChatBlobs(value);
  memory.reset();
  await writeJson("chats/chat/target.json", stored);
  vi.mocked(api.headBlob).mockResolvedValue(false);
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  await sync.flushPending();
  expect(api.appendEvents).not.toHaveBeenCalled();
  expect(await readJson("chats/chat/target.json")).toEqual(JSON.parse(JSON.stringify(stored)));
});

it("checks each attachment on the server once per session", async () => {
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  const messages = [userMessage([mediaFromDataUrl("data:image/png;base64,YWJj")])];
  for (const extra of [[], [userMessage("again")]]) {
    await sync.saveChat({ ...chat(), messages: [...messages, ...extra] });
    await sync.flushPending();
    await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  }
  expect(api.appendEvents).toHaveBeenCalledTimes(2);
  expect(api.headBlob).toHaveBeenCalledTimes(1);
});

it("retains shared server attachments when one of their chats is deleted", async () => {
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  const messages = [userMessage([mediaFromDataUrl("data:image/png;base64,YWJj")])];
  for (const id of ["first", "second"]) await sync.saveChat({ ...chat(), id, messages });
  await sync.flushPending();
  await vi.waitFor(async () => expect(await readJson("chats/second/target.json")).toBeUndefined());
  await sync.deleteChat("first");
  await sync.flushPending();
  await vi.waitFor(() => expect(api.deleteChat).toHaveBeenCalledWith("first", 1));
  expect(await readLocalChat("second", false)).toMatchObject({ id: "second" });
});

it.each(["decryption", "misplaced", "gap"])(
  "rejects a %s failure without committing earlier frames from the batch",
  async (failure) => {
    const dek = await generateStoreKey();
    const frame = await encryptEvent(dek, { body: diffChat(null, await extractChatBlobs(chat())) }, "user", "chat", 1);
    const seq = failure === "gap" ? 3 : 2;
    const second =
      failure === "decryption"
        ? "invalid"
        : await encryptEvent(
            dek,
            {
              body: [{ type: "meta", title: "updated" }],
            },
            "user",
            "chat",
            failure === "misplaced" ? seq + 1 : seq,
          );
    vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: seq, updated: "2026-01-02" }]);
    vi.mocked(api.readEvents).mockResolvedValue([
      { id: "first", seq: 1, frame },
      { id: "second", seq, frame: second },
    ]);
    const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
    await expect(sync.pull()).rejects.toThrow();
    expect(await readText("chats/chat/history.jsonl")).toBeUndefined();
    expect((await readJson<{ heads: Record<string, number> }>("_sync/state.json"))?.heads.chat).toBeUndefined();
    vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 1, updated: "2026-01-02" }]);
    vi.mocked(api.readEvents).mockResolvedValue([{ id: "first", seq: 1, frame }]);
    expect(await sync.pull()).toMatchObject([{ id: "chat" }]);
  },
);

it("rejects a complete HTTP response that omits the advertised final chat frames", async () => {
  const dek = await generateStoreKey();
  const frame = await encryptEvent(dek, { body: diffChat(null, await extractChatBlobs(chat())) }, "user", "chat", 1);
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: 2, updated: "2026-01-02" }]);
  vi.mocked(api.readEvents).mockResolvedValue([{ id: "first", seq: 1, frame }]);
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await expect(sync.pull()).rejects.toThrow("Incomplete backup");
  expect(await readText("chats/chat/history.jsonl")).toBeUndefined();
  vi.mocked(api.readEvents).mockResolvedValue([]);
  await expect(sync.pull()).rejects.toThrow("Incomplete backup");
});

it("shares one baseline between tabs so events are neither re-applied nor diffed against stale state", async () => {
  stubWebLocks();
  const dek = await generateStoreKey();
  const frames: { seq: number; id: string; frame: string }[] = [];
  vi.mocked(api.appendEvents).mockImplementation(async (_id, seq, events) => {
    if (seq !== frames.length) return null;
    events.forEach((event, index) => frames.push({ seq: seq + index + 1, ...event }));
    return { newSeq: frames.length };
  });
  vi.mocked(api.readEvents).mockImplementation(async (_id, from) => frames.filter((frame) => frame.seq > from));
  const first = await ChatSync.create({ userId: "user", accountId: "user", dek });
  const second = await ChatSync.create({ userId: "user", accountId: "user", dek });
  const firstChanged = vi.fn();
  const secondChanged = vi.fn();
  first.subscribeRemoteChanges(firstChanged);
  second.subscribeRemoteChanges(secondChanged);

  await first.saveChat(chat());
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: frames.length, updated: "2026-01-02" }]);
  await second.pull();
  expect(secondChanged).toHaveBeenCalledWith([expect.objectContaining({ id: "chat" })]);
  expect(api.readEvents).not.toHaveBeenCalled();
  expect((await readLocalChat("chat", false))?.messages).toHaveLength(1);

  const posted = frames.length;
  await second.saveChat({ ...chat(), messages: [...chat().messages, userMessage("from the second tab")] });
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  expect(vi.mocked(api.appendEvents).mock.calls.at(-1)?.[1]).toBe(posted);
  expect(await readJson<{ heads: Record<string, number> }>("_sync/state.json")).toMatchObject({
    heads: { chat: frames.length },
  });
  expect((await readLocalChat("chat", false))?.messages).toHaveLength(2);
  vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: frames.length, updated: "2026-01-02" }]);
  await first.pull();
  expect(firstChanged).toHaveBeenCalledWith([expect.objectContaining({ messages: expect.any(Array) })]);
  expect(firstChanged.mock.calls.at(-1)?.[0][0].messages).toHaveLength(2);
  expect(api.readEvents).not.toHaveBeenCalled();
});

it("keeps a locked tab's save while an unlocked tab clears its acknowledged target", async () => {
  stubWebLocks();
  await stashPendingTarget(chat());
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek: await generateStoreKey() });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = opfs.readJson;
  let clearing = false;
  const read = vi.spyOn(opfs, "readJson").mockImplementation(async (path) => {
    const value = await original(path);
    if (!clearing && path === "chats/chat/target.json" && vi.mocked(api.appendEvents).mock.calls.length > 0) {
      clearing = true;
      await blocked;
    }
    return value;
  });
  try {
    const flushing = sync.flushPending();
    await vi.waitFor(() => expect(clearing).toBe(true));
    const saving = stashPendingTarget({ ...chat(), title: "saved by locked tab" });
    // Let the competing save reach storage if it does not share the target lock.
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    await Promise.all([flushing, saving]);
    expect(await readJson("chats/chat/target.json")).toMatchObject({ title: "saved by locked tab" });
  } finally {
    release();
    read.mockRestore();
  }
});

it("splits a large upload across append requests and commits each accepted part", { timeout: 60_000 }, async () => {
  const dek = await generateStoreKey();
  const big = "x".repeat(4_500_000);
  const messages = Array.from({ length: 12 }, () => userMessage(big));
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  vi.mocked(api.appendEvents)
    .mockImplementationOnce(async (_id, seq, events) => ({ newSeq: seq + events.length }))
    .mockRejectedValueOnce(new Error("offline"));
  await sync.saveChat({ ...chat(), messages });
  await vi.waitFor(() => expect(api.appendEvents).toHaveBeenCalledTimes(2), { timeout: 30_000 });
  const [first, second] = vi.mocked(api.appendEvents).mock.calls;
  expect(first[1]).toBe(0);
  expect(second[1]).toBe(first[2].length);
  const bytes = (events: { frame: string }[]) => events.reduce((sum, event) => sum + event.frame.length, 0);
  expect(bytes(first[2])).toBeLessThan(64 * 1024 * 1024);
  expect(await readJson<{ heads: Record<string, number> }>("_sync/state.json")).toMatchObject({
    heads: { chat: first[2].length },
  });

  // The retry resumes after the accepted part instead of starting over.
  vi.mocked(api.appendEvents).mockImplementation(async (_id, seq, events) => ({ newSeq: seq + events.length }));
  await sync.flushPending();
  const retry = vi.mocked(api.appendEvents).mock.calls[2];
  expect(retry[1]).toBe(first[2].length);
  expect(await readJson("chats/chat/target.json")).toBeUndefined();
  expect((await readLocalChat("chat", false))?.messages).toHaveLength(12);
});

it.each([
  { messageCount: 1, compacts: true },
  { messageCount: 12, compacts: false },
])(
  "compacts only snapshots that fit one append request ($messageCount messages)",
  { timeout: 60_000 },
  async ({ messageCount, compacts }) => {
    const dek = await generateStoreKey();
    const value = {
      ...chat(),
      messages: Array.from({ length: messageCount }, () => userMessage("x".repeat(4_500_000))),
    };
    const stored = await extractChatBlobs(value);
    await writeText("chats/chat/history.jsonl", encodeHistory(diffChat(null, stored), { head: 1, count: 49 }));
    await writeJson("chats/chat/chat.json", stored);
    await writeJson("_sync/state.json", {
      userId: "user",
      heads: { chat: 1 },
      entriesSinceCompact: { chat: 49 },
    });
    await stashPendingTarget({ ...value, title: "updated title" });
    const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
    vi.mocked(api.appendEvents)
      .mockImplementationOnce(async (_id, seq, events) => ({ newSeq: seq + events.length }))
      .mockImplementationOnce(async (_id, seq, events) => ({ newSeq: seq + events.length }))
      .mockRejectedValueOnce(new Error("connection lost during compaction"));

    await sync.flushPending();

    const baseline = (await readChatHistory("chat"))?.chat;
    expect(baseline?.messages).toHaveLength(value.messages.length);
    expect(baseline).toEqual(JSON.parse(JSON.stringify({ ...stored, title: "updated title" })));
    expect(await readJson("chats/chat/target.json")).toBeUndefined();
    if (compacts) {
      expect(api.appendEvents).toHaveBeenCalledTimes(2);
      expect(vi.mocked(api.appendEvents).mock.calls[1][2].length).toBeGreaterThan(1);
      expect(api.compactChat).toHaveBeenCalledWith("chat", 3);
    } else {
      expect(api.appendEvents).toHaveBeenCalledOnce(); // Only the title delta is published.
      expect(api.compactChat).not.toHaveBeenCalled();
    }
  },
);

it("skips compaction when its snapshot conflicts instead of compacting before a delta", async () => {
  const dek = await generateStoreKey();
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  const value = chat();
  // The 50th logged entry triggers compaction.
  for (let index = 0; index < 49; index++) {
    await sync.saveChat({ ...value, title: `title ${index}` });
    await sync.flushPending();
  }
  vi.mocked(api.appendEvents).mockReset();
  vi.mocked(api.appendEvents).mockImplementation(async (_id, seq, events) => {
    const payload = await decryptEvent<{ body: { type: string }[] }>(dek, events[0].frame, "user", "chat", seq + 1);
    return payload.body[0].type === "init" ? null : { newSeq: seq + events.length };
  });
  await sync.saveChat({ ...value, title: "final" });
  await sync.flushPending();
  await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
  expect(api.compactChat).not.toHaveBeenCalled();
});

describe("pending edits made without another device's newer events", () => {
  const hello = userMessage("hello");
  const v1 = (): Chat => ({
    id: "chat",
    created: new Date("2026-01-01"),
    updated: new Date("2026-01-02"),
    model: null,
    messages: [hello],
  });

  /** Server log whose events turn each state into the next; seq starts at 1. */
  async function serve(dek: Awaited<ReturnType<typeof generateStoreKey>>, states: Chat[]) {
    const frames: { seq: number; id: string; frame: string }[] = [];
    let previous = null;
    for (const [index, state] of states.entries()) {
      const next = await extractChatBlobs(state);
      const body = diffChat(previous, next);
      frames.push({
        seq: index + 1,
        id: `e${index}`,
        frame: await encryptEvent(dek, { body }, "user", "chat", index + 1),
      });
      previous = next;
    }
    vi.mocked(api.listChats).mockResolvedValue([{ id: "chat", headSeq: frames.length, updated: "2026-01-05" }]);
    vi.mocked(api.readEvents).mockImplementation(async (_id, from) => frames.filter((frame) => frame.seq > from));
  }

  async function posted(dek: Awaited<ReturnType<typeof generateStoreKey>>, chatId: string) {
    const calls = vi.mocked(api.appendEvents).mock.calls.filter(([id]) => id === chatId);
    return Promise.all(
      calls.map(
        async ([, seq, events]) =>
          (await decryptEvent<{ body: { type: string }[] }>(dek, events[0].frame, "user", chatId, seq + 1)).body,
      ),
    );
  }

  it("keeps a divergent local edit and backs up the other device's version as a conflicted copy first", async () => {
    const dek = await generateStoreKey();
    await serve(dek, [v1()]);
    await (await ChatSync.create({ userId: "user", accountId: "user", dek })).pull();
    const remote = { ...v1(), messages: [hello, userMessage("B: one"), userMessage("B: two")] };
    await serve(dek, [v1(), remote]);
    const offline = userMessage("A: offline");
    await stashPendingTarget({ ...v1(), baseSeq: 1, messages: [hello, offline] });

    const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
    await sync.pull();
    await sync.flushPending();

    const calls = vi.mocked(api.appendEvents).mock.calls.map(([id]) => id);
    const copyId = calls.find((id) => id.startsWith("conflict-"))!;
    expect(copyId).toBeDefined();
    expect(calls.indexOf(copyId)).toBeLessThan(calls.indexOf("chat"));
    const copy = await readLocalChat(copyId, false);
    expect(copy?.customTitle).toBe("Untitled chat (conflicted copy)");
    expect(copy?.messages.map((m) => m.id)).toEqual(remote.messages.map((m) => m.id));
    expect((await readLocalChat("chat", false))?.messages.map((m) => m.id)).toEqual([hello.id, offline.id]);
  });

  it("downloads attachments a conflicted copy needs but this device no longer has", async () => {
    const dek = await generateStoreKey();
    await serve(dek, [v1()]);
    await (await ChatSync.create({ userId: "user", accountId: "user", dek })).pull();
    const remote = { ...v1(), messages: [hello, userMessage([mediaFromDataUrl("data:image/png;base64,YWJj")])] };
    const [blobId] = collectChatBlobIds(await extractChatBlobs(remote));
    await serve(dek, [v1(), remote]);
    vi.mocked(api.getBlob).mockResolvedValue(await encryptBlob(dek, new TextEncoder().encode("abc"), "user", blobId));
    await stashPendingTarget({ ...v1(), baseSeq: 1, messages: [hello, userMessage("A: offline")] });

    const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
    await sync.pull();
    await opfs.deleteFile(`chats/chat/blobs/${blobId}.bin`);
    await sync.flushPending();

    const copyId = vi
      .mocked(api.appendEvents)
      .mock.calls.map(([id]) => id)
      .find((id) => id.startsWith("conflict-"))!;
    expect(await readText(`chats/${copyId}/blobs/${blobId}.bin`)).toBe("abc");
  });

  it("adopts a newer backup over an older copy left by a reset instead of truncating it", async () => {
    const dek = await generateStoreKey();
    await serve(dek, [v1()]);
    await (await ChatSync.create({ userId: "user", accountId: "user", dek })).pull();
    await resetLocalBackupState();
    const newer = { ...v1(), messages: [...v1().messages, userMessage("newer one"), userMessage("newer two")] };
    await serve(dek, [newer]);

    const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
    await sync.pull();
    await sync.flushPending();

    expect(api.appendEvents).not.toHaveBeenCalled();
    expect(await readJson("chats/chat/target.json")).toBeUndefined();
    expect((await readLocalChat("chat", false))?.messages).toHaveLength(3);
  });

  it("appends a stale edit that extends the newer backup without truncating it", async () => {
    const dek = await generateStoreKey();
    await serve(dek, [v1()]);
    await (await ChatSync.create({ userId: "user", accountId: "user", dek })).pull();
    await serve(dek, [v1(), { ...v1(), title: "renamed elsewhere" }]);
    await stashPendingTarget({ ...v1(), baseSeq: 1, messages: [...v1().messages, userMessage("A: next")] });

    const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
    await sync.pull();
    await sync.flushPending();

    const bodies = await posted(dek, "chat");
    expect(bodies.flat().map((entry) => entry.type)).not.toContain("truncate");
    expect(bodies.flat().map((entry) => entry.type)).toContain("message");
    expect(vi.mocked(api.appendEvents).mock.calls.some(([id]) => id.startsWith("conflict-"))).toBe(false);
  });

  it("uploads destructive edits made from the latest backup, including after its own uploads", async () => {
    const dek = await generateStoreKey();
    const answered = { ...v1(), messages: [...v1().messages, userMessage("first answer")] };
    await serve(dek, [answered]);
    await (await ChatSync.create({ userId: "user", accountId: "user", dek })).pull();
    const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
    await sync.saveChat({ ...answered, baseSeq: 1, messages: [...v1().messages, userMessage("regenerated")] });
    await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());
    await sync.saveChat({ ...answered, baseSeq: 1, messages: [...v1().messages, userMessage("regenerated again")] });
    await vi.waitFor(async () => expect(await readJson("chats/chat/target.json")).toBeUndefined());

    expect((await posted(dek, "chat")).map((body) => body.map((entry) => entry.type))).toEqual([
      ["replace"],
      ["replace"],
    ]);
    expect(vi.mocked(api.appendEvents).mock.calls.some(([id]) => id.startsWith("conflict-"))).toBe(false);
  });
});
