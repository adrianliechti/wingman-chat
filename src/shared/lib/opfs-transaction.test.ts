import { beforeEach, expect, it, vi } from "vitest";
import { writeFileChanges } from "./opfs-transaction";
import { MemoryOpfs } from "./test-support/memoryOpfs";

const memory = new MemoryOpfs();
beforeEach(() => {
  memory.reset();
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => memory.root } });
});

it("rereads the previous bytes when the first read hits a transient InvalidStateError", async () => {
  memory.put("chats/one/chat.json", "old");
  let attempts = 0;
  memory.beforeSnapshotRead = async () => {
    if (attempts++ === 0)
      throw new DOMException("The state had changed since it was read from disk.", "InvalidStateError");
  };
  await writeFileChanges(new Map([["chats/one/chat.json", new Blob(["new"])]]));
  expect(await memory.files.get("chats/one/chat.json")!.text()).toBe("new");
  expect(attempts).toBe(2);
});

it("rolls back to the previous bytes read before a failed write", async () => {
  memory.put("chats/one/chat.json", "old");
  let writes = 0;
  memory.beforeWrite = async () => {
    if (writes++ === 0) throw new DOMException("Injected", "QuotaExceededError");
  };
  await expect(writeFileChanges(new Map([["chats/one/chat.json", new Blob(["new"])]]))).rejects.toThrow("Injected");
  expect(await memory.files.get("chats/one/chat.json")!.text()).toBe("old");
});
