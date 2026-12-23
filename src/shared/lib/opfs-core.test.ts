import { beforeEach, describe, expect, it, vi } from "vitest";
import * as opfs from "./opfs-core";
import { MemoryOpfs } from "./test-support/memoryOpfs";

const memory = new MemoryOpfs();
beforeEach(() => {
  memory.reset();
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => memory.root } });
});

describe("stale File snapshots", () => {
  const stale = () => new DOMException("The file changed", "NotReadableError");

  it("rereads text and JSON that a concurrent writer replaced after getFile", async () => {
    memory.put("state.json", '{"head":1}');
    let rewrites = 0;
    memory.beforeSnapshotRead = async (path) => {
      if (rewrites++ === 0) memory.put(path, '{"head":2}');
    };
    expect(await opfs.readJson("state.json")).toEqual({ head: 2 });
    expect(rewrites).toBe(2);
  });

  it("reads a JSON file that a write has created but not yet filled as missing", async () => {
    memory.put("state.json", "");
    expect(await opfs.readJson("state.json")).toBeUndefined();
  });

  it("gives up after repeated stale reads", async () => {
    const read = vi.fn(async () => {
      throw stale();
    });
    await expect(opfs.retryStaleRead(read)).rejects.toThrow("The file changed");
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("retries a snapshot whose file was replaced mid-read and reports it missing once deleted", async () => {
    memory.put("draft.txt", "before");
    let reads = 0;
    memory.beforeSnapshotRead = async (path) => {
      if (reads++ > 0) return;
      await memory.root.removeEntry(path);
      throw new DOMException("Missing file", "NotFoundError");
    };
    expect(await opfs.readText("draft.txt")).toBeUndefined();
  });

  it("retries Chromium's InvalidStateError for a changed snapshot", async () => {
    let calls = 0;
    const read = vi.fn(async () => {
      if (calls++ === 0)
        throw new DOMException(
          "An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.",
          "InvalidStateError",
        );
      return "ok";
    });
    expect(await opfs.retryStaleRead(read)).toBe("ok");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does not retry other errors", async () => {
    const read = vi.fn(async () => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    await expect(opfs.retryStaleRead(read)).rejects.toThrow("Quota exceeded");
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("OPFS writes", () => {
  it("serializes a directory deletion after an in-flight conditional file write", async () => {
    memory.put("agents/one/file.txt", "old");
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    memory.beforeWrite = async (path) => {
      if (path !== "agents/one/file.txt") return;
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    const write = opfs.replaceFileIfUnchanged("agents/one/file.txt", 1000, { blob: new Blob(["remote"]) });
    await started;
    let deleted = false;
    const deletion = opfs.deleteDirectory("agents/one").then(() => {
      deleted = true;
    });
    await Promise.resolve();
    expect(deleted).toBe(false);
    release();
    await Promise.all([write, deletion]);
    expect(await opfs.readText("agents/one/file.txt")).toBeUndefined();
  });

  it("serializes log appends and preserves the committed log after a failed append", async () => {
    memory.put("history.jsonl", "first\n");
    await Promise.all([
      opfs.appendBlob("history.jsonl", new Blob(["second\n"])),
      opfs.appendBlob("history.jsonl", new Blob(["third\n"])),
    ]);
    expect(await opfs.readText("history.jsonl")).toBe("first\nsecond\nthird\n");
    memory.beforeWrite = async () => {
      throw new Error("disk full");
    };
    await expect(opfs.appendBlob("history.jsonl", new Blob(["lost\n"]))).rejects.toThrow("disk full");
    expect(await opfs.readText("history.jsonl")).toBe("first\nsecond\nthird\n");
    expect(memory.aborted).toEqual(["history.jsonl"]);
  });

  it("aborts a failed write without committing its partial bytes over the last good file", async () => {
    memory.put("profile.json", '{"name":"Before"}');
    memory.beforeWrite = async () => {
      throw new Error("Quota exceeded");
    };
    await expect(opfs.writeJson("profile.json", { name: "After" })).rejects.toThrow("Quota exceeded");
    expect(await opfs.readJson("profile.json")).toEqual({ name: "Before" });
    expect(memory.aborted).toEqual(["profile.json"]);
    expect(memory.closed).toEqual([]);
  });

  it("does not treat corrupt JSON as a missing file", async () => {
    memory.put("profile.json", "{broken");
    await expect(opfs.readJson("profile.json")).rejects.toThrow(/profile.json/);
    expect(await opfs.readJson("missing.json")).toBeUndefined();
  });

  it("removes a newly created placeholder after failure so the next load is not poisoned", async () => {
    memory.beforeWrite = async () => {
      throw new Error("quota");
    };
    await expect(opfs.writeJson("new.json", { value: 1 })).rejects.toThrow("quota");
    expect(await opfs.readJson("new.json")).toBeUndefined();
  });
});

describe("collection indexes", () => {
  it("preserves concurrent additions", async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => opfs.upsertIndexEntry("chats", { id: String(i), updated: "2026-01-01" })),
    );
    expect((await opfs.readIndex("chats")).map((entry) => entry.id).sort()).toEqual(
      Array.from({ length: 12 }, (_, i) => String(i)).sort(),
    );
  });

  it("does not restore a removed entry when another record is saved concurrently", async () => {
    await opfs.upsertIndexEntry("chats", { id: "old", updated: "2026-01-01" });
    await Promise.all([
      opfs.removeIndexEntry("chats", "old"),
      opfs.upsertIndexEntry("chats", { id: "new", updated: "2026-01-02" }),
    ]);
    expect(await opfs.readIndex("chats")).toEqual([{ id: "new", updated: "2026-01-02" }]);
  });

  it("repairs an invalid index from stored records before updating it", async () => {
    memory.put("chats/index.json", '{"unexpected":true}');
    memory.put("chats/kept/chat.json", '{"id":"kept","title":"Kept","created":"2020-01-01","updated":"2020-01-02"}');
    await opfs.upsertIndexEntry("chats", { id: "new", updated: "2026-01-01" });
    expect(await opfs.readIndex("chats")).toEqual([
      { id: "kept", title: "Kept", created: "2020-01-01", updated: "2020-01-02" },
      { id: "new", updated: "2026-01-01" },
    ]);
  });

  it("repairs a corrupt index on read and keeps salvageable entries", async () => {
    memory.put("chats/index.json", '[{"id":"one","updated":"2019-05-05","customTitle":"Mine"},{"broken":true}]');
    memory.put("chats/one/chat.json", '{"id":"one","messages":[]}');
    memory.put("chats/two/chat.json", '{"id":"two","updated":"2021-01-01","messages":[]}');
    expect(await opfs.readIndex("chats")).toEqual([
      { id: "one", updated: "2019-05-05" },
      { id: "two", updated: "2021-01-01" },
    ]);
    expect(await opfs.readJson("chats/index.json")).toEqual([
      { id: "one", updated: "2019-05-05" },
      { id: "two", updated: "2021-01-01" },
    ]);
    memory.put("plugins/index.json", "not json");
    memory.put("plugins/tool/plugin.json", '{"id":"tool","title":"Tool","installedAt":"2022-02-02"}');
    expect(await opfs.readIndex("plugins")).toEqual([{ id: "tool", title: "Tool", updated: "2022-02-02" }]);
    memory.put("unknown/index.json", '[{"id":"a","updated":"2020-01-01"},null]');
    expect(await opfs.readIndex("unknown")).toEqual([{ id: "a", updated: "2020-01-01" }]);
  });
});
