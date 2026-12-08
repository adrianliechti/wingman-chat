import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PersistenceQueue } from "@/shared/lib/persistence";
import { assistantMessage, userMessage } from "@/shared/lib/messages";
import type { Chat } from "@/shared/types/chat";
import { ChatStore } from "./chatStore";
import { chatEntry } from "./chatStorage";

const chat = (id: string): Chat => ({
  id,
  title: id,
  created: null,
  updated: null,
  model: null,
  messages: [userMessage(`Body of ${id}`, { id: `${id}-prompt`, createdAt: new Date(0) })],
});
const storedChats = new Map<string, Chat>();
const storage = {
  index: vi.fn(async () => [chatEntry(chat("one")), chatEntry(chat("two"))]),
  load: vi.fn(async (id: string) => chat(id)),
  store: vi.fn(async (_chat: Chat) => {}),
  update: vi.fn(async (id: string, edit: (chat: Chat) => Chat): Promise<Chat | undefined> => {
    const saved = edit(await storage.load(id));
    await storage.store(saved);
    return saved;
  }),
  remove: vi.fn(async (_id: string) => {}),
};
let queue: PersistenceQueue;
let store: ChatStore;
beforeEach(() => {
  vi.clearAllMocks();
  storedChats.clear();
  storage.index.mockReset().mockImplementation(async () => [chatEntry(chat("one")), chatEntry(chat("two"))]);
  storage.store.mockReset().mockImplementation(async (record) => {
    storedChats.set(record.id, record);
  });
  storage.load.mockReset().mockImplementation(async (id) => storedChats.get(id) ?? chat(id));
  queue = new PersistenceQueue(vi.fn(), 60_000);
  store = new ChatStore(queue, storage);
});
afterEach(async () => {
  await queue.stop();
});

describe("lazy chat collection", () => {
  it("adopts remote changes and deletions without overwriting queued local edits", async () => {
    await store.initialize();
    await store.loadChat("one");
    await store.loadChat("two");
    store.updateChat("one", () => ({ title: "local edit" }));
    store.applyRemoteChats([{ ...chat("one"), title: "stale server title" }, chat("three")]);
    expect(store.getChat("one")?.title).toBe("local edit");
    expect(store.getChat("two")).toBeUndefined();
    expect(store.getChat("three")).toBeUndefined();
    expect(store.getSnapshot().chats.map((entry) => entry.id)).toEqual(["one", "three"]);
    await queue.flush();
    store.applyRemoteChats([{ ...chat("one"), title: "remote edit" }, chat("three")]);
    expect(store.getChat("one")?.title).toBe("remote edit");
  });

  it("loads just the index and coalesces selection reads", async () => {
    await Promise.all([store.initialize(), store.initialize()]);
    expect(storage.index).toHaveBeenCalledOnce();
    expect(storage.load).not.toHaveBeenCalled();
    expect(store.getSnapshot().chats[0]).not.toHaveProperty("messages");
    const first = store.loadChat("one");
    expect(store.loadChat("one")).toBe(first);
    await first;
    expect(await store.loadChat("one")).toBe(store.getChat("one"));
    expect(storage.load).toHaveBeenCalledOnce();
    expect(store.getChat("two")).toBeUndefined();
  });

  it("same-event edits see fresh immutable records", async () => {
    const original = await store.loadChat("one");
    store.updateChat("one", () => ({ title: "First" }));
    store.updateChat("one", (current) => ({ customTitle: `${current.title} + second` }));
    await queue.flush();
    expect(original.title).toBe("one");
    expect(store.getChat("one")).toMatchObject({ title: "First", customTitle: "First + second" });
    expect(storage.store).toHaveBeenCalledOnce();
    expect(storage.store).toHaveBeenCalledWith(store.getChat("one"));
  });

  it.each(["before", "during"])("saves an edit made %s the initial chat write", async (timing) => {
    let release: (() => void) | undefined;
    const update = vi.fn(async (id: string, edit: (chat: Chat) => Chat) => {
      const current = storedChats.get(id);
      if (!current) return undefined;
      const next = edit(current);
      storedChats.set(id, next);
      return next;
    });
    store = new ChatStore(queue, { ...storage, update });
    if (timing === "during") {
      storage.store.mockImplementationOnce(async (record) => {
        await new Promise<void>((resolve) => (release = resolve));
        storedChats.set(record.id, record);
      });
    }
    const creating = store.createChat("fresh");
    if (timing === "during") await vi.waitFor(() => expect(release).toBeDefined());
    store.updateChat("fresh", () => ({ title: "Edited before creation completed" }));
    release?.();

    expect(await creating).toMatchObject({ id: "fresh", title: "Edited before creation completed" });
    expect(storedChats.get("fresh")).toEqual(store.getChat("fresh"));
    expect(update).toHaveBeenCalledTimes(timing === "during" ? 1 : 0);
  });

  it.each([true, false])("recreates a deleted chat only for queued messages: %s", async (message) => {
    await store.initialize();
    await store.loadChat("one");
    storage.update.mockResolvedValueOnce(undefined);
    store.updateChat("one", (current) =>
      message
        ? { messages: [...current.messages, userMessage("Typed before the deletion arrived")] }
        : { title: "Renamed" },
    );
    await queue.flush();

    if (message) {
      expect(storage.store).toHaveBeenCalledWith(expect.objectContaining({ id: "one" }));
      expect(JSON.stringify(store.getChat("one")?.messages)).toContain("Typed before the deletion arrived");
    } else {
      expect(storage.store).not.toHaveBeenCalled();
      expect(store.getChat("one")).toBeUndefined();
    }
  });

  it("refreshes peer chats from disk while keeping pending edits", async () => {
    await store.initialize();
    await store.loadChat("one");
    await store.loadChat("two");
    store.updateChat("two", () => ({ title: "unsaved" }));
    const updated = { ...chat("one"), title: "edited by peer" };
    storedChats.set(updated.id, updated);
    storage.index.mockResolvedValue([chatEntry(updated), chatEntry(chat("three"))]);

    await store.refreshLocal(["one", "two", "three"]);

    expect(store.getChat("one")).toEqual(updated);
    expect(store.getChat("two")).toMatchObject({ title: "unsaved" });
    expect(store.getSnapshot().chats.map(({ title }) => title)).toEqual(["unsaved", "edited by peer", "three"]);
    expect(store.getChat("three")).toBeUndefined();
  });

  it.each(["another tab", "another device"])("invalidates a pending read after deletion by %s", async (source) => {
    await store.initialize();
    let complete!: (chat: Chat) => void;
    storage.load.mockReturnValueOnce(new Promise((resolve) => (complete = resolve)));
    const opened = store.loadChat("one");
    if (source === "another tab") {
      storage.index.mockResolvedValue([chatEntry(chat("two"))]);
      await store.refreshLocal(["one"]);
    } else {
      store.applyRemoteChats([chat("two")]);
    }
    expect(store.getSnapshot().chats.map(({ id }) => id)).toEqual(["two"]);

    const recreated = { ...chat("one"), title: "Recreated" };
    storedChats.set(recreated.id, recreated);
    storage.index.mockResolvedValue([chatEntry(recreated), chatEntry(chat("two"))]);
    await store.refreshLocal(["one"]);
    const reopening = store.loadChat("one");
    complete(chat("one"));
    await expect(opened).rejects.toThrow("was deleted");
    expect(await reopening).toEqual(recreated);
    expect(store.getChat("one")).toEqual(recreated);
  });

  it.each([
    ["current transcript", 2],
    ["replacement transcript", 1],
    ["explicit base", 0],
  ] as const)("persists the correct backup base when saving a %s from a stale tab", async (edit, baseSeq) => {
    const initial = { ...chat("one"), baseSeq: 1 };
    storedChats.set(initial.id, initial);
    await store.loadChat(initial.id);
    const newer = { ...initial, baseSeq: 2, messages: [...initial.messages, assistantMessage("Saved elsewhere")] };
    storedChats.set(initial.id, newer);

    const continuation = userMessage("Continued in the stale tab");
    const replacement = [...initial.messages, continuation];
    store.updateChat(initial.id, (cached) => ({
      title: "Edited in the stale tab",
      ...(edit === "replacement transcript" && { messages: [...cached.messages, continuation] }),
      ...(edit === "explicit base" && { messages: replacement, baseSeq: 0 }),
    }));
    await queue.flush();

    expect(storedChats.get(initial.id)).toMatchObject({
      title: "Edited in the stale tab",
      messages: edit === "current transcript" ? newer.messages : replacement,
      baseSeq,
    });
  });

  it("edits an unloaded conversation without overwriting its body, and flush waits for that load", async () => {
    let release!: (value: Chat) => void;
    storage.load.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await store.initialize();
    store.updateChat("one", () => ({ title: "Renamed" }));
    let flushed = false;
    const flushing = queue.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false);
    store.updateChat("one", (current) => ({ customTitle: current.title }));
    release(chat("one"));
    await flushing;
    expect(store.getChat("one")).toMatchObject({
      title: "Renamed",
      customTitle: "Renamed",
      messages: chat("one").messages,
    });
    expect(storage.store.mock.lastCall?.[0]).toEqual(store.getChat("one"));
  });

  it("does not resurrect a deleted record when its pending read finishes", async () => {
    let release!: (value: Chat) => void;
    storage.load.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await store.initialize();
    const loading = store.loadChat("one").catch((error: unknown) => error);
    await store.deleteChat("one");
    release(chat("one"));
    expect(await loading).toBeInstanceOf(Error);
    expect(store.getChat("one")).toBeUndefined();
    expect(store.getSnapshot().chats.map((entry) => entry.id)).toEqual(["two"]);
    expect(storage.store).not.toHaveBeenCalled();
  });

  it("searches unloaded text without filling the conversation cache and includes unsaved edits", async () => {
    await store.initialize();
    expect(await store.searchChats("Body of two", new AbortController().signal)).toEqual(
      new Map([["two", { messageId: "two-prompt", excerpt: "Body of two" }]]),
    );
    expect(store.getChat("two")).toBeUndefined();
    await store.loadChat("one");
    store.updateChat("one", () => ({
      messages: [userMessage("unsaved needle", { id: "edited" })],
    }));
    expect(await store.searchChats("needle", new AbortController().signal)).toEqual(
      new Map([["one", { messageId: "edited", excerpt: "unsaved needle" }]]),
    );
    expect(storage.store).not.toHaveBeenCalled();
  });

  it("cancels an obsolete search between manifest reads", async () => {
    await store.initialize();
    const controller = new AbortController();
    storage.load.mockImplementationOnce(async (id) => {
      controller.abort();
      return chat(id);
    });
    await expect(store.searchChats("Body", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(storage.load).toHaveBeenCalledOnce();
  });
  it("does not return a newly created chat that was deleted while its initial write was pending", async () => {
    let release!: () => void;
    storage.store.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const creating = store.createChat();
    const rejected = expect(creating).rejects.toThrow("was deleted");
    const id = store.getSnapshot().chats[0].id;
    await vi.waitFor(() => expect(storage.store).toHaveBeenCalledOnce());
    const deleting = store.deleteChat(id);
    release();
    await Promise.all([rejected, deleting]);
    expect(store.getChat(id)).toBeUndefined();
    expect(store.getSnapshot().chats).toEqual([]);
    expect(storage.remove).toHaveBeenCalledWith(id);
  });

  it("merges a delayed index with local creations, deletions and edits still waiting for their first read", async () => {
    let release!: (entries: ReturnType<typeof chatEntry>[]) => void;
    storage.index.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const initializing = store.initialize();
    const created = await store.createChat();
    await store.deleteChat("two");
    store.updateChat("one", () => ({ title: "renamed" }));
    release([chatEntry(chat("one")), chatEntry(chat("two"))]);
    await initializing;
    expect(store.getSnapshot().chats.map((entry) => entry.id)).toEqual([created.id, "one"]);
    await queue.flush();
    expect(store.getChat("one")).toMatchObject({ title: "renamed", messages: chat("one").messages });
  });

  it("removes earlier matches if a chat is deleted while a later search read is pending", async () => {
    await store.initialize();
    storage.load.mockImplementationOnce(async (id) => {
      await store.deleteChat("one");
      return chat(id);
    });
    expect(await store.searchChats("one", new AbortController().signal)).toEqual(new Map());
  });

  it("prefers the first visible passage over a matching title and skips hidden feedback", async () => {
    await store.initialize();
    await store.loadChat("one");
    store.updateChat("one", () => ({
      title: "Needle planning",
      messages: [
        userMessage("Hidden needle", { metadata: { kind: "runtime_feedback" } }),
        assistantMessage("Summarized needle", { metadata: { kind: "summary" } }),
        assistantMessage("First NEEDLE passage", { id: "first" }),
        userMessage("Later needle", { id: "later" }),
      ],
    }));
    expect(await store.searchChats("  needle  ", new AbortController().signal)).toEqual(
      new Map([["one", { messageId: "first", excerpt: "First NEEDLE passage" }]]),
    );
  });

  it("keeps title-only results and does not read manifests for empty queries", async () => {
    await store.initialize();
    expect(await store.searchChats(" \n ", new AbortController().signal)).toEqual(new Map());
    expect(storage.load).not.toHaveBeenCalled();
    await store.loadChat("two");
    store.updateChat("two", () => ({ customTitle: "Annual review" }));
    expect(await store.searchChats("annual", new AbortController().signal)).toEqual(
      new Map([["two", { excerpt: "Annual review" }]]),
    );
  });

  it("retries a failed lazy read without losing queued edits", async () => {
    storage.load.mockRejectedValueOnce(new Error("temporary read error"));
    store.updateChat("one", () => ({ title: "pending rename" }));
    await expect(store.loadChat("one")).rejects.toThrow("temporary read error");
    await queue.flush();
    expect(store.getChat("one")).toMatchObject({ title: "pending rename", messages: chat("one").messages });
    expect(storage.store).toHaveBeenCalledWith(store.getChat("one"));
  });
});
