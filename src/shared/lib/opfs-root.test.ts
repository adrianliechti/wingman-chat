import { beforeEach, expect, it, vi } from "vitest";
import { MemoryOpfs } from "./test-support/memoryOpfs";

const broken = () =>
  new DOMException(
    "An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.",
    "InvalidStateError",
  );

const local = new MemoryOpfs();
const recovery = new MemoryOpfs();
const values = new Map<string, string>();

function stubBrowser(getDirectory: () => Promise<FileSystemDirectoryHandle>) {
  vi.stubGlobal("navigator", {
    storage: { getDirectory },
    storageBuckets: {
      keys: async () => ["wingman-recovery"],
      open: vi.fn(async () => ({ getDirectory: async () => recovery.root })),
    },
  });
}

async function load() {
  vi.resetModules();
  return import("./opfs-core");
}

beforeEach(() => {
  // Skip the retry back-off so each test checks the outcome, not the wait.
  vi.stubGlobal("setTimeout", (callback: () => void) => {
    queueMicrotask(callback);
    return 0;
  });
  local.reset();
  recovery.reset();
  values.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
});

it("reopens storage on a later call after earlier attempts fail", async () => {
  let calls = 0;
  stubBrowser(async () => (calls++ < 3 ? Promise.reject(broken()) : local.root));
  const opfs = await load();
  await expect(opfs.readJson("profile.json")).rejects.toThrow("state had changed");
  await opfs.writeJson("profile.json", { name: "Me" });
  expect(await local.files.get("profile.json")!.text()).toBe('{"name":"Me"}');
});

it("retries a write that briefly fails with InvalidStateError", async () => {
  stubBrowser(async () => local.root);
  let attempts = 0;
  local.beforeWrite = async () => {
    if (attempts++ === 0) throw broken();
  };
  const opfs = await load();
  await opfs.writeJson("profile.json", { name: "Me" });
  expect(await local.files.get("profile.json")!.text()).toBe('{"name":"Me"}');
  expect(attempts).toBe(2);
});

it("reports a write that keeps failing", async () => {
  stubBrowser(async () => local.root);
  const write = vi.fn(async () => Promise.reject(broken()));
  local.beforeWrite = write;
  const opfs = await load();
  await expect(opfs.writeJson("profile.json", {})).rejects.toThrow("state had changed");
  expect(write).toHaveBeenCalledTimes(3);
});

it("keeps using the recovery storage an earlier release moved this browser to", async () => {
  values.set("wingman:storage-bucket", "wingman-recovery");
  const getDirectory = vi.fn(async () => local.root);
  stubBrowser(getDirectory);
  const opfs = await load();

  await opfs.writeJson("profile.json", { name: "Me" });
  expect(await recovery.files.get("profile.json")!.text()).toBe('{"name":"Me"}');
  expect(getDirectory).not.toHaveBeenCalled();
});

it.each([true, false])("clears both stores with a recovery bucket preference present: %s", async (hasPreference) => {
  if (hasPreference) values.set("wingman:storage-bucket", "wingman-recovery");
  local.put("chats/local/chat.json", "{}");
  recovery.put("chats/recovered/chat.json", "{}");
  stubBrowser(async () => local.root);
  const opfs = await load();

  await opfs.clearAll();

  expect(local.files.size).toBe(0);
  expect(recovery.files.size).toBe(0);
});

it("clears recovery storage and reports when the original store could not be cleared", async () => {
  values.set("wingman:storage-bucket", "wingman-recovery");
  values.set("wingman:workspace-owner", "me");
  recovery.put("chats/recovered/chat.json", "{}");
  stubBrowser(async () => Promise.reject(broken()));
  const opfs = await load();

  await expect(opfs.clearAll()).rejects.toThrow("Some data may remain in the original browser storage");
  expect(recovery.files.size).toBe(0);
  expect(values.get("wingman:workspace-owner")).toBe("me");
});
