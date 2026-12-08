import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSync, resetLocalBackupState, stashPendingTarget } from "@/shared/lib/chatSync";
import * as api from "@/shared/lib/storeClient";
import { MemoryOpfs } from "@/shared/lib/test-support/memoryOpfs";
import { PersistenceQueue, withPersistenceLock } from "@/shared/lib/persistence";
import * as opfs from "@/shared/lib/opfs";
import { assistantMessage, mediaFromDataUrl, text, userMessage } from "@/shared/lib/messages";
import type { Chat } from "@/shared/types/chat";
import { loadChat, loadChatIndex, removeChat, storeChat } from "./chatStorage";
import { createAttachmentLoader } from "./chatAttachments";
import { generateStoreKey } from "@/shared/lib/test-support/storeKey";
import { encodeHistory, readLocalChat, readPendingTarget } from "@/shared/lib/localChats";
import { diffChat } from "@/shared/lib/chatLog";
import { ChatStore } from "./chatStore";

vi.mock("@/shared/lib/storeClient", () => ({
  listChats: vi.fn(),
  readEvents: vi.fn(),
  appendEvents: vi.fn(),
  headBlob: vi.fn(),
  deleteChat: vi.fn(),
}));
const config = vi.hoisted(() => ({ chat: { retentionDays: 0 }, store: false }));
vi.mock("@/shared/config", () => ({ getConfig: () => config }));
const memory = new MemoryOpfs();
const chat = (id = "chat"): Chat => ({
  id,
  created: new Date("2026-01-01"),
  updated: new Date(),
  model: null,
  messages: [],
});
const image = (value = "YWJj", name?: string) => mediaFromDataUrl(`data:image/jpeg;base64,${value}`, name);
const activateBackup = () => memory.put("_sync/backup.json", JSON.stringify({ accountId: "account" }));

beforeEach(() => {
  memory.reset();
  memory.tickMtimes = true;
  config.chat.retentionDays = 0;
  config.store = false;
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => memory.root } });
  vi.stubGlobal(
    "FileReader",
    class {
      result = "";
      onload = () => {};
      readAsDataURL(blob: Blob) {
        void blob.arrayBuffer().then((bytes) => {
          this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`;
          this.onload();
        });
      }
    },
  );
});

describe("chat persistence", () => {
  it("keeps attachments the confirmed backup version still references", async () => {
    const withImage = { ...chat(), messages: [userMessage([image()])] };
    const synced = await opfs.extractChatBlobs(withImage);
    const [blobId] = opfs.collectChatBlobIds(synced);
    await opfs.writeText("chats/chat/history.jsonl", encodeHistory(diffChat(null, synced), { head: 1, count: 1 }));

    // A pending local edit that predates the downloaded version lacks the image.
    await storeChat({ ...chat(), messages: [userMessage("offline edit")] });
    expect(await opfs.fileExists(`chats/chat/blobs/${blobId}.bin`)).toBe(true);

    await opfs.deleteFile("chats/chat/history.jsonl");
    await storeChat({ ...chat(), messages: [userMessage("offline edit")] });
    expect(await opfs.fileExists(`chats/chat/blobs/${blobId}.bin`)).toBe(false);
  });

  it("preserves a native save made while backup tracking is being reset", async () => {
    config.store = true;
    activateBackup();
    const value = { ...chat(), title: "before reset" };
    await storeChat(value);
    await opfs.writeText("chats/chat/history.jsonl", "");
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    memory.beforeRead = async (path) => {
      if (path !== "chats/chat/history.jsonl") return;
      memory.beforeRead = undefined;
      entered();
      await blocked;
    };
    const resetting = withPersistenceLock("backup-reset", () => resetLocalBackupState());
    await started;
    const updated = { ...value, title: "saved during reset", messages: [userMessage("new message")] };
    const saving = storeChat(updated);
    try {
      // Let an unprotected save finish while reset still holds its older snapshot.
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      release();
      await Promise.all([resetting, saving]);
    }
    expect(await loadChat(value.id)).toEqual(updated);
    expect(await opfs.readJson("chats/chat/target.json")).toMatchObject({ title: updated.title });
    expect(await opfs.readText("chats/chat/history.jsonl")).toBeUndefined();
  });

  it("round-trips native widgets without moving app data back onto tool results", async () => {
    const value = chat();
    value.messages = [
      assistantMessage([
        { type: "tool-call", id: "app", name: "app", arguments: "{}", state: "complete" },
        { type: "tool-result", toolCallId: "app", content: [text("Visible")], state: "complete" },
        {
          type: "ui-resource",
          serverId: "server",
          toolCallId: "app",
          toolName: "app",
          resource: { uri: "ui://app", mimeType: "text/html;profile=mcp-app", text: "<p>Saved HTML</p>" },
          meta: {
            mcpResult: {
              content: [{ type: "text", text: "Visible" }],
              structuredContent: { count: 2 },
              _meta: { private: true },
            },
            ui: { permissions: { microphone: {} }, csp: { connectDomains: ["https://example.test"] } },
          },
        },
      ]),
    ];
    await storeChat(value);
    expect(await loadChat(value.id)).toMatchObject(value);
    expect((await opfs.readJson<opfs.StoredChat>("chats/chat/chat.json"))?.messages[0].parts[1]).not.toHaveProperty(
      "metadata",
    );
    expect(await opfs.fileExists("chats/chat/chat.legacy.json")).toBe(false);
  });

  it("rejects unsupported versions without changing records or deleting retention candidates", async () => {
    const stored = { ...(await opfs.extractChatBlobs(chat())), version: 99 };
    memory.put("chats/chat/chat.json", JSON.stringify(stored));
    memory.put("chats/index.json", JSON.stringify([{ id: "chat", updated: "2020-01-01" }]));
    config.chat.retentionDays = 30;
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(loadChat("chat")).rejects.toThrow("Unsupported chat record version: 99");
      expect(await loadChatIndex()).toHaveLength(1);
      expect(await opfs.readJson("chats/chat/chat.json")).toEqual(stored);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("lists other chats when an unindexed chat cannot be read", async () => {
    await storeChat(chat("good"));
    memory.put("chats/bad/chat.json", JSON.stringify({ ...(await opfs.extractChatBlobs(chat("bad"))), version: 99 }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await loadChatIndex()).map((entry) => entry.id)).toEqual(["good"]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("replays history whose last line was torn by a crash", async () => {
    config.store = true;
    const stored = await opfs.extractChatBlobs({ ...chat(), title: "survives" });
    await opfs.writeText(
      "chats/chat/history.jsonl",
      encodeHistory(diffChat(null, stored), { head: 1, count: 1 }) + '{"type":"chec',
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await readLocalChat("chat")).toMatchObject({ title: "survives" });
    } finally {
      vi.restoreAllMocks();
    }
  });
  it.each([false, true])(
    "reads only metadata at startup with online backup %s and resolves attachments on demand",
    async (online) => {
      config.store = online;
      if (online) activateBackup();
      const value = chat();
      value.messages = [userMessage([image()])];
      await storeChat(value);
      const reads: string[] = [];
      memory.beforeRead = async (path) => {
        reads.push(path);
      };
      expect(await loadChatIndex()).toHaveLength(1);
      expect(reads).toEqual(["chats/index.json"]);
      const manifest = (await loadChat(value.id, false))!;
      expect(reads).toEqual([
        "chats/index.json",
        "chats/chat/chat.json",
        ...(online ? ["chats/chat/target.json"] : []),
      ]);
      expect(JSON.stringify(manifest.messages)).toContain("blob:sha256-");
      const load = createAttachmentLoader(value.id);
      expect(await load(manifest.messages)).toMatchObject(value.messages);
      expect(JSON.stringify(manifest.messages)).toContain("blob:sha256-");
      const readCount = reads.length;
      await load(manifest.messages);
      expect(reads).toHaveLength(readCount);
    },
  );

  it("keeps indexed flat chats visible when online backup is enabled", async () => {
    config.store = true;
    memory.put("chats/old.json", JSON.stringify(await opfs.extractChatBlobs(chat("old"))));
    await opfs.upsertIndexEntry("chats", { id: "old", title: "Older chat", updated: "2026-01-02" });
    const reads: string[] = [];
    memory.beforeRead = async (path) => {
      reads.push(path);
    };
    expect(await loadChatIndex()).toMatchObject([{ id: "old", title: "Older chat" }]);
    expect(reads).toEqual(["chats/index.json"]);
    expect(await loadChat("old", false)).toMatchObject({ id: "old" });
  });

  it("keeps healthy chat listings available when another indexed or unindexed transcript is corrupt", async () => {
    config.store = true;
    await storeChat(chat("healthy"));
    await storeChat(chat("broken"));
    memory.put("chats/broken/chat.json", "{invalid");
    memory.put("chats/unindexed/chat.json", "{invalid");
    expect((await loadChatIndex()).map((entry) => entry.id).sort()).toEqual(["broken", "healthy"]);
    expect(await loadChat("healthy", false)).toMatchObject({ id: "healthy" });
  });

  it("repairs an interrupted metadata update with online backup without scanning healthy transcripts", async () => {
    config.store = true;
    activateBackup();
    const original = { ...chat(), title: "original" };
    await storeChat(original);
    await storeChat(chat("healthy"));
    const updated = { ...original, title: "updated", projectId: "project", updated: new Date(Date.now() + 1000) };
    memory.beforeWrite = async (path) => {
      if (path === "chats/index.json") throw new Error("index write failed");
    };
    await expect(storeChat(updated)).rejects.toThrow("index write failed");
    memory.beforeWrite = undefined;
    const reads: string[] = [];
    memory.beforeRead = async (path) => {
      reads.push(path);
    };
    expect((await loadChatIndex()).find((entry) => entry.id === original.id)).toMatchObject({
      title: updated.title,
      projectId: updated.projectId,
      updated: updated.updated,
    });
    expect(reads.some((path) => path.startsWith("chats/healthy/"))).toBe(false);
    expect(await opfs.listFiles("_sync/chat-index")).toEqual([]);
    expect(await loadChat(original.id, false)).toMatchObject(updated);
  });

  it("saves local-only chats without an outbox or index repair marker", async () => {
    config.store = true;
    const writes: string[] = [];
    memory.beforeWrite = async (path) => {
      writes.push(path);
    };
    await storeChat(chat());
    expect(writes).toEqual(["chats/chat/chat.json", "chats/index.json"]);
  });

  it("prefers a newer native save over an outbox left by an earlier backup build", async () => {
    const pending = { ...(await opfs.extractChatBlobs({ ...chat(), title: "stale outbox" })), baseSeq: 3 };
    memory.put("chats/chat/target.json", JSON.stringify(pending));
    memory.put("chats/chat/history.jsonl", "");
    const edited = { ...chat(), title: "edited without backup" };
    await storeChat(edited);
    expect(await loadChat(edited.id)).toMatchObject({ title: edited.title });
    expect(await readPendingTarget(edited.id)).toMatchObject({ title: edited.title, baseSeq: 3 });
  });

  it("round-trips the native record: identities, usage, phases, resume, metadata and rich tool output", async () => {
    const value = chat();
    value.resume = {
      resumeState: { threadId: "chat", runId: "run" },
    };
    value.metadata = { "@tanstack/ai-compaction": { "chat/child": { compactedMessages: [] } } };
    value.messages = [
      assistantMessage(
        [
          text("Working", { phase: "commentary" }),
          { type: "tool-call", id: "call", name: "vision", arguments: "{}", state: "complete", output: [image()] },
          {
            type: "tool-result",
            toolCallId: "call",
            content: [image()],
            state: "complete",
            metadata: { meta: { revision: 2 } },
          },
        ],
        {
          id: "message",
          createdAt: new Date("2026-01-01"),
          metadata: {
            runId: "run",
            usage: { outputTokens: 3 },
          },
        },
      ),
    ];
    await storeChat(value);
    expect(await loadChat(value.id)).toMatchObject(value);
    expect(await loadChat(value.id, false)).toMatchObject({ resume: value.resume, metadata: value.metadata });
    const stored = await opfs.readJson<opfs.StoredChat>("chats/chat/chat.json");
    expect(stored?.version).toBe(2);
    expect(JSON.stringify(stored)).not.toContain("base64");
    expect(JSON.stringify(stored)).toContain("image/jpeg");
    expect(stored).toMatchObject({ resume: value.resume, metadata: value.metadata });
  });

  it("migrates legacy phases at load without inventing provider item ids", async () => {
    const value = chat();
    value.messages = [
      assistantMessage("WorkingDone", {
        id: "legacy-phases",
        metadata: {
          runId: "saved-run",
          textSegments: [
            { content: "Working", phase: "commentary" },
            { content: "Done", phase: "final_answer" },
          ],
        },
      }),
    ];
    await storeChat(value);
    const original = await opfs.readJson("chats/chat/chat.json");
    const loaded = (await loadChat(value.id))!;
    expect(loaded.messages[0]).toMatchObject({
      id: "legacy-phases",
      parts: [text("Working", { phase: "commentary" }), text("Done", { phase: "final_answer" })],
      metadata: { runId: "saved-run" },
    });
    expect(loaded.messages[0].metadata).not.toHaveProperty("textSegments");
    expect(loaded.messages[0].metadata?.tanstack?.responseItems).toBeUndefined();
    expect(await opfs.readJson("chats/chat/chat.legacy.json")).toEqual(original);
    await storeChat(loaded);
    expect(await loadChat(value.id)).toEqual(loaded);
  });

  it("a failed manifest save keeps the last committed attachments readable", async () => {
    const value = chat();
    value.messages = [userMessage([image()])];
    await storeChat(value);
    memory.beforeWrite = async (path) => {
      if (path.endsWith("chat.json")) throw new Error("disk full");
    };
    await expect(storeChat({ ...value, messages: [] })).rejects.toThrow();
    expect((await loadChat(value.id))!.messages[0].parts[0]).toMatchObject({
      source: { type: "data", value: "YWJj", mimeType: "image/jpeg" },
    });
  });

  it("stores subagent conversations and attachments using the native message format", async () => {
    const value = chat();
    value.messages = [
      assistantMessage(
        [
          {
            type: "subagent",
            subagent: {
              id: "child",
              name: "research",
              status: "finished",
              messages: [
                assistantMessage(
                  [
                    {
                      type: "subagent",
                      subagent: {
                        id: "nested",
                        name: "inspect",
                        status: "finished",
                        messages: [
                          assistantMessage(
                            [
                              { type: "tool-call", id: "call", name: "read", arguments: "{}", state: "complete" },
                              {
                                type: "tool-result",
                                toolCallId: "call",
                                content: [image(), mediaFromDataUrl("data:text/plain;base64,bm90ZXM=", "notes.txt")],
                                state: "complete",
                              },
                            ],
                            { id: "result" },
                          ),
                        ],
                      },
                    },
                  ],
                  { id: "child-message" },
                ),
              ],
            },
          },
        ],
        { id: "parent" },
      ),
    ];
    await storeChat(value);
    const manifest = (await loadChat(value.id, false))!;
    expect(JSON.stringify(manifest.messages)).not.toContain("base64");
    expect(JSON.stringify(manifest.messages)).toContain('"parts"');
    const loaded = await createAttachmentLoader(value.id)(manifest.messages);
    expect(loaded).toMatchObject(value.messages);
    // Saving references must keep blobs owned by a nested child.
    await storeChat(manifest);
    expect(await opfs.listChatBlobs(value.id)).toHaveLength(2);
    expect((await loadChat(value.id))?.messages).toMatchObject(value.messages);
    await storeChat({ ...manifest, messages: [] });
    expect(await opfs.listChatBlobs(value.id)).toHaveLength(0);
  });

  it("finishes sibling blob writes before a failed save releases the lock to deletion", async () => {
    let release!: () => void;
    let held = false;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    memory.beforeWrite = async (path, blob) => {
      if (!path.includes("/blobs/")) return;
      if ((await blob.text()) === "slow") {
        held = true;
        await gate;
      } else throw new Error("failed blob");
    };
    const value = chat();
    value.messages = [userMessage([image("c2xvdw=="), image("ZmFpbA==")])];
    const saving = storeChat(value).catch(() => {});
    await vi.waitFor(() => expect(held).toBe(true));
    let deleted = false;
    const deleting = removeChat(value.id).then(() => {
      deleted = true;
    });
    await Promise.resolve();
    expect(deleted).toBe(false);
    release();
    await Promise.all([saving, deleting]);
    expect([...memory.files.keys()].filter((path) => path.startsWith("chats/chat/"))).toEqual([]);
  });

  it("keeps a missing attachment reference available for a later partial restore", async () => {
    memory.put(
      "chats/chat/chat.json",
      JSON.stringify({
        ...chat(),
        version: 2,
        messages: [
          userMessage([
            { type: "document", source: { type: "url", value: "blob:missing" }, metadata: { filename: "x.pdf" } },
          ]),
        ],
      }),
    );
    const loaded = (await loadChat("chat"))!;
    await storeChat(loaded);
    expect(JSON.stringify(await opfs.readJson("chats/chat/chat.json"))).toContain("blob:missing");
  });

  it("retention uses the saved chat date rather than a stale index date", async () => {
    config.chat.retentionDays = 1;
    await storeChat(chat());
    await opfs.upsertIndexEntry("chats", { id: "chat", updated: "2000-01-01" });
    expect((await loadChatIndex()).map((item) => item.id)).toEqual(["chat"]);
    expect(await opfs.fileExists("chats/chat/chat.json")).toBe(true);
  });

  it("failed saves remain retryable with the newest snapshot", async () => {
    const queue = new PersistenceQueue(vi.fn());
    await storeChat(chat());
    memory.beforeWrite = async () => {
      throw new Error("quota");
    };
    queue.schedule("chat", () => storeChat({ ...chat(), title: "unsaved" }));
    await expect(queue.flush()).rejects.toThrow();
    memory.beforeWrite = undefined;
    queue.schedule("chat", () => storeChat({ ...chat(), title: "latest" }));
    await queue.flush();
    expect((await loadChat("chat"))!.title).toBe("latest");
  });

  it("repairs an incomplete content-addressed blob when the same attachment is saved again", async () => {
    const value = chat();
    value.messages = [userMessage([image()])];
    await storeChat(value);
    const [path] = [...memory.files.keys()].filter((path) => path.includes("/blobs/"));
    memory.put(path, "");
    await storeChat(value);
    expect((await loadChat("chat"))!.messages[0].parts[0]).toMatchObject({
      source: { type: "data", value: "YWJj", mimeType: "image/jpeg" },
    });
  });
});

it("keeps an online-saved chat visible and editable after switching to local backups without server requests", async () => {
  vi.mocked(api.appendEvents).mockImplementation(async (_id, seq, events) => ({ newSeq: seq + events.length }));
  vi.mocked(api.headBlob).mockResolvedValue(true);
  const dek = await generateStoreKey();
  const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
  const value = chat();
  value.messages = [userMessage("saved online")];
  await sync.saveChat(value);
  await vi.waitFor(async () => expect(await opfs.readJson("chats/chat/target.json")).toBeUndefined());
  expect(await opfs.fileExists("chats/chat/history.jsonl")).toBe(true);
  expect(await opfs.fileExists("chats/chat/chat.json")).toBe(true);
  vi.mocked(api.appendEvents).mockClear();
  expect((await loadChatIndex()).map((entry) => entry.id)).toContain(value.id);
  expect(await loadChat(value.id)).toMatchObject(value);
  const edited = {
    ...value,
    updated: new Date(Date.now() + 1000),
    messages: [...value.messages, userMessage("edited locally")],
  };
  await storeChat(edited);
  expect(await loadChat(value.id)).toMatchObject(edited);
  expect(api.appendEvents).not.toHaveBeenCalled();
  const resumed = await ChatSync.create({ userId: "user", accountId: "user", dek });
  await resumed.flushPending();
  expect(api.appendEvents).toHaveBeenCalled();
});

it("includes pending online chats in local mode even before any sync state was committed", async () => {
  const value = chat("pending-chat");
  await stashPendingTarget(value);
  expect(await opfs.fileExists("_sync/state.json")).toBe(false);
  expect((await loadChatIndex()).map((entry) => entry.id)).toContain(value.id);
  expect(await loadChat(value.id)).toMatchObject(value);
});

it("defers online retention until reconciliation instead of deleting a stale startup snapshot", async () => {
  config.store = true;
  config.chat.retentionDays = 1;
  const expired = { ...chat("expired"), updated: new Date("2000-01-01") };
  await storeChat(expired);
  await storeChat(chat("recent"));
  await opfs.writeJson("_sync/state.json", { userId: "user", heads: { expired: 1 } });
  await opfs.writeText("drafts/chat-expired/draft.json", "{}");
  expect((await loadChatIndex()).map((entry) => entry.id)).toEqual(["recent", "expired"]);
  expect(await opfs.fileExists("chats/expired/chat.json")).toBe(true);
  expect(await opfs.fileExists("drafts/chat-expired/draft.json")).toBe(true);
  expect(await opfs.readJson("_sync/deletes/u-user/expired.json")).toBeUndefined();
  expect(api.deleteChat).not.toHaveBeenCalled();
});

it("does not resurrect stale chat index entries after an online deletion", async () => {
  config.store = true;
  await storeChat(chat("deleted"));
  await opfs.deleteDirectory("chats/deleted");
  expect(await loadChatIndex()).toEqual([]);
});

it("recovers a local edit from the shared pending target if the native save fails", async () => {
  config.store = true;
  activateBackup();
  const value = chat();
  await storeChat(value);
  await stashPendingTarget(value);
  const edited = { ...value, title: "Pending local edit", messages: [userMessage("recover this edit")] };
  memory.beforeWrite = async (path) => {
    if (path === "chats/chat/chat.json") throw new Error("disk full");
  };
  await expect(storeChat(edited)).rejects.toThrow("disk full");
  memory.beforeWrite = undefined;
  expect(await loadChat(value.id)).toMatchObject(edited);
  expect((await loadChatIndex()).find((entry) => entry.id === value.id)?.title).toBe(edited.title);
  expect(await opfs.readJson("chats/chat/target.json")).toMatchObject({ title: edited.title });
});

it.each([false, true])(
  "keeps an uploaded local edit after a failed native save with engine restart %s",
  async (restart) => {
    config.store = true;
    activateBackup();
    vi.mocked(api.appendEvents).mockImplementation(async (_id, seq, events) => ({ newSeq: seq + events.length }));
    vi.mocked(api.headBlob).mockResolvedValue(true);
    const dek = await generateStoreKey();
    const original = chat();
    await storeChat(original);
    const sync = await ChatSync.create({ userId: "user", accountId: "user", dek });
    await sync.flushPending();
    const updated = { ...original, title: "recover this update", messages: [userMessage("new message")] };
    memory.beforeWrite = async (path) => {
      if (path === "chats/chat/chat.json") throw new Error("native write failed");
    };
    await expect(storeChat(updated)).rejects.toThrow("native write failed");
    memory.beforeWrite = undefined;
    const recovered = restart ? await ChatSync.create({ userId: "user", accountId: "user", dek }) : sync;
    await recovered.flushPending();
    expect(await opfs.readJson("chats/chat/target.json")).toBeUndefined();
    expect(await loadChat(original.id, false)).toMatchObject(updated);
    expect(await opfs.listFiles("_sync/chat-index")).toEqual([]);
  },
);

it.each([false, true])("keeps both continuations from two stale tabs with backup configured %s", async (backup) => {
  config.store = backup;
  if (backup) activateBackup();
  const shared = userMessage("Shared prompt");
  const original = { ...chat(), messages: [shared] };
  await storeChat(original);
  const firstQueue = new PersistenceQueue(vi.fn(), 60_000);
  const secondQueue = new PersistenceQueue(vi.fn(), 60_000);
  try {
    const first = new ChatStore(firstQueue);
    const second = new ChatStore(secondQueue);
    await Promise.all([first.loadChat(original.id), second.loadChat(original.id)]);
    first.updateChat(original.id, (current) => ({
      messages: [...current.messages, userMessage([text("First tab's work"), image()])],
    }));
    second.updateChat(original.id, (current) => ({
      messages: [...current.messages, userMessage("Second tab's work")],
    }));
    await firstQueue.flush();
    await secondQueue.flush();

    const summaries = await loadChatIndex();
    expect(summaries).toHaveLength(2);
    const saved = await loadChat(original.id, false);
    expect(JSON.stringify(saved?.messages)).toContain("Second tab's work");
    const copy = summaries.find(({ id }) => id !== original.id)!;
    expect(copy.customTitle).toContain("(conflicted copy)");
    const copied = (await loadChat(copy.id, false))!;
    expect(JSON.stringify(copied.messages)).toContain("First tab's work");
    const [blobId] = opfs.collectChatBlobIds(copied);
    expect(await (await opfs.getChatBlob(copy.id, blobId))?.text()).toBe("abc");
    if (backup) expect(await readPendingTarget(copy.id)).toBeDefined();
  } finally {
    await Promise.all([firstQueue.stop(), secondQueue.stop()]);
  }
});

it("keeps a single chat when its own tab replaces an attachment-bearing response", async () => {
  const original = { ...chat(), messages: [userMessage("Shared prompt")] };
  await storeChat(original);
  const queue = new PersistenceQueue(vi.fn(), 60_000);
  try {
    const store = new ChatStore(queue);
    await store.loadChat(original.id);
    store.updateChat(original.id, (current) => ({ messages: [...current.messages, assistantMessage([image()])] }));
    await queue.flush();
    store.updateChat(original.id, () => ({
      messages: [...original.messages, assistantMessage("Replacement response")],
    }));
    await queue.flush();

    expect((await loadChatIndex()).map(({ id }) => id)).toEqual([original.id]);
    expect(JSON.stringify((await loadChat(original.id, false))?.messages)).toContain("Replacement response");
  } finally {
    await queue.stop();
  }
});
