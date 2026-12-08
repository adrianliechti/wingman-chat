import { beginChatBackupPause, finishChatBackupPause } from "./chatBackupActivity";
import { beforeEach, expect, it, vi } from "vitest";
import { FileSync, type FileSyncActivity } from "./fileSync";
import { generateDEK } from "./crypto";
import { writeJson } from "./opfs-core";
import * as opfs from "./opfs-core";
import { MemoryOpfs } from "./test-support/memoryOpfs";
import * as api from "./storeClient";

vi.mock("./storeClient", () => ({
  listFiles: vi.fn(),
  listFileStates: vi.fn(async () => ({ files: await (await import("./storeClient")).listFiles() })),
  getFile: vi.fn(),
  putFile: vi.fn(),
  deleteFile: vi.fn(),
  ServerError: class extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
}));
const memory = new MemoryOpfs();
beforeEach(() => {
  vi.resetAllMocks();
  memory.reset();
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => memory.root } });
  vi.mocked(api.putFile).mockResolvedValue("etag");
  vi.mocked(api.listFiles).mockResolvedValue([]);
});

it("keeps oversized files local without reporting an error or blocking other uploads", async () => {
  const path = "agents/large/file.bin";
  memory.put(path, "small test data");
  memory.put("agents/other/file.bin", "other");
  const original = opfs.readFileMetadata;
  const metadata = vi.spyOn(opfs, "readFileMetadata").mockImplementation(async (requested) => {
    const result = await original(requested);
    return requested === path && result ? { ...result, size: 256 * 1024 * 1024 + 1 } : result;
  });
  const reads: string[] = [];
  memory.beforeSnapshotRead = async (requested) => {
    reads.push(requested);
  };
  try {
    const sync = await FileSync.create({
      userId: "alice",
      accountId: "alice",
      dek: generateDEK(),
    });
    await sync.fullSync();
    let activity!: FileSyncActivity;
    sync.subscribeActivity((value) => {
      activity = value;
    });
    expect(activity.pendingCount).toBe(0);
    expect(activity.lastError).toBeNull();
    expect(activity.localOnly).toEqual([expect.stringContaining("256 MiB backup limit")]);
    expect(reads).not.toContain(path);
    expect(api.putFile).toHaveBeenCalledOnce();
  } finally {
    metadata.mockRestore();
  }
});

it("reports the initial file backup total and advances only confirmed uploads", async () => {
  memory.put("agents/first/AGENTS.md", "first");
  memory.put("agents/second/AGENTS.md", "second");
  vi.mocked(api.putFile).mockResolvedValueOnce("first").mockRejectedValueOnce(new Error("upload interrupted"));
  const sync = await FileSync.create({
    userId: "alice",
    accountId: "alice",
    dek: generateDEK(),
  });
  const activity: FileSyncActivity[] = [];
  sync.subscribeActivity((value) => activity.push(value));
  await sync.fullSync();
  expect(
    activity.some((a) => a.progress.some((p) => p.direction === "backup" && p.total === 2 && p.completed === 1)),
  ).toBe(true);
  expect(activity.some((a) => a.progress.some((p) => p.completed === 2))).toBe(false);
  expect(activity.at(-1)).toMatchObject({
    syncing: false,
    progress: [],
    pendingCount: 1,
    lastError: "upload interrupted",
  });
});

it("keeps a file pending after an allocation failure and retries automatically", async () => {
  const path = "agents/example/attachment.bin";
  const sync = await FileSync.create({ userId: "alice", accountId: "alice", dek: generateDEK() });
  const flush = vi.spyOn(sync, "flushDirty");
  const originalRead = memory.beforeSnapshotRead;
  const read = vi.fn(async (requested: string) => {
    if (requested === path) throw new RangeError("Array buffer allocation failed");
  });
  memory.put(path, "saved attachment");
  memory.beforeSnapshotRead = read;
  vi.useFakeTimers();
  try {
    await sync.fullSync();
    expect(api.putFile).not.toHaveBeenCalled();
    const activity = vi.fn<(value: FileSyncActivity) => void>();
    sync.subscribeActivity(activity);
    expect(activity).toHaveBeenLastCalledWith(expect.objectContaining({ pendingCount: 1, lastError: null }));
    expect(read.mock.calls.filter(([requested]) => requested === path)).toHaveLength(1);

    memory.beforeSnapshotRead = originalRead;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(flush).toHaveBeenCalledOnce();
    await flush.mock.results[0].value;
    expect(api.putFile).toHaveBeenCalledOnce();
    expect(activity).toHaveBeenLastCalledWith(expect.objectContaining({ pendingCount: 0, lastError: null }));
  } finally {
    sync.stop();
    vi.useRealTimers();
  }
});

it("preserves the previous account workspace when another account signs in", async () => {
  const { ChatSync } = await import("./chatSync");
  memory.put("agents/private/AGENTS.md", "previous account data");
  await writeJson("_sync/state.json", { userId: "alice", heads: {} });
  await writeJson("_sync/files.json", { userId: "alice", entries: {} });
  const key = generateDEK();
  await expect(ChatSync.create({ userId: "bob", accountId: "bob", dek: key })).rejects.toThrow(/another account/);
  await expect(FileSync.create({ userId: "bob", accountId: "bob", dek: key })).rejects.toThrow(/another account/);
  expect(memory.files.has("agents/private/AGENTS.md")).toBe(true);
  expect(api.putFile).not.toHaveBeenCalled();
});

it("keeps generated workspace files local until the LLM request finishes", async () => {
  const sync = await FileSync.create({
    userId: "alice",
    accountId: "alice",
    dek: generateDEK(),
  });
  const release = beginChatBackupPause("chat");
  try {
    memory.put("agents/generated/AGENTS.md", "partial generated content");
    await sync.fullSync();
    expect(api.putFile).not.toHaveBeenCalled();
    memory.put("agents/generated/AGENTS.md", "final generated content");
  } finally {
    await finishChatBackupPause(release);
  }
  await sync.flushDirty();
  expect(api.putFile).toHaveBeenCalledOnce();
});

it("defers an upload if streaming starts while file encryption is pending", async () => {
  const cryptoModule = await import("./crypto");
  const encrypt = cryptoModule.encryptFile;
  let release: (() => void) | undefined;
  const spy = vi.spyOn(cryptoModule, "encryptFile").mockImplementationOnce(async (...args) => {
    release = beginChatBackupPause("chat");
    return encrypt(...args);
  });
  const sync = await FileSync.create({
    userId: "alice",
    accountId: "alice",
    dek: generateDEK(),
  });
  memory.put("agents/paused/AGENTS.md", "pending write");
  try {
    await sync.fullSync();
    expect(spy).toHaveBeenCalled();
    expect(api.putFile).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    if (release) await finishChatBackupPause(release);
  }
  await sync.flushDirty();
  expect(api.putFile).toHaveBeenCalledOnce();
});
