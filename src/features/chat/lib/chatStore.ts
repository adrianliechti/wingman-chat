import type { PersistenceQueue } from "@/shared/lib/persistence";
import { firstMessageMatch, searchExcerpt, type ChatSearchMatch } from "./chatSearch";
import type { ChatEntry } from "@/shared/types/chat";
import type { Chat } from "@/shared/types/chat";
import {
  chatEntry,
  loadChat,
  loadChatIndex,
  removeChat,
  storeChat,
  updateStoredChat,
  type StoredChatEdit,
} from "./chatStorage";

const defaultStorage = {
  index: loadChatIndex,
  load: (id: string) => loadChat(id, false),
  store: storeChat,
  update: updateStoredChat,
  remove: removeChat,
};

/** A small index plus conversations loaded on demand, with synchronous edit ownership. */
export class ChatStore {
  private readonly queue: PersistenceQueue;
  private readonly storage: typeof defaultStorage;
  private snapshot: { chats: ChatEntry[]; isLoaded: boolean; revision: number } = {
    chats: [],
    isLoaded: false,
    revision: 0,
  };
  private readonly listeners = new Set<() => void>();
  private readonly records = new Map<string, Chat>();
  private readonly loading = new Map<string, Promise<Chat>>();
  private readonly edits = new Map<string, StoredChatEdit[]>();
  private readonly creating = new Map<string, Chat>();
  private readonly deleted = new Set<string>();
  private initializing?: Promise<void>;
  private localRefresh = 0;
  private readonly changedLocally = new Set<string>();

  constructor(queue: PersistenceQueue, storage = defaultStorage) {
    this.queue = queue;
    this.storage = storage;
  }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getChat = (id: string): Chat | undefined => this.records.get(id);

  private publish(chats = this.snapshot.chats, isLoaded = this.snapshot.isLoaded): void {
    this.snapshot = { chats, isLoaded, revision: this.snapshot.revision + 1 };
    this.listeners.forEach((listener) => listener());
  }

  initialize = (): Promise<void> => {
    this.initializing ??= this.storage
      .index()
      .then((loaded) => {
        const local = this.snapshot.chats;
        this.publish(
          [...local, ...loaded.filter((item) => !this.deleted.has(item.id) && !local.some((c) => c.id === item.id))],
          true,
        );
      })
      .catch((error) => {
        this.publish(undefined, true);
        this.initializing = undefined;
        throw error;
      });
    return this.initializing;
  };

  refreshLocal = async (ids: readonly string[]): Promise<void> => {
    for (const id of ids) this.changedLocally.add(id);
    const refresh = ++this.localRefresh;
    await this.initialize();
    const records = new Map(this.records);
    const summaries = new Map(this.snapshot.chats.map((chat) => [chat.id, chat]));
    const loaded = await this.storage.index();
    const currentIds = new Set(loaded.map((chat) => chat.id));
    const reloaded = await Promise.all(
      [...records.keys()]
        .filter((id) => currentIds.has(id) && this.changedLocally.has(id))
        .map(async (id) => [id, await this.storage.load(id)] as const),
    );
    if (refresh !== this.localRefresh) return;
    const removed = new Set([...this.changedLocally].filter((id) => !currentIds.has(id) && !this.queue.hasPending(id)));
    for (const id of removed) this.discardRecord(id);
    this.changedLocally.clear();

    const preserve = (id: string) =>
      this.queue.hasPending(id) || this.loading.has(id) || this.records.get(id) !== records.get(id);
    const local = this.snapshot.chats.filter(
      (entry) => !removed.has(entry.id) && (preserve(entry.id) || summaries.get(entry.id) !== entry),
    );
    for (const id of records.keys()) {
      if (!currentIds.has(id) && !preserve(id)) this.records.delete(id);
    }
    for (const [id, chat] of reloaded) {
      if (preserve(id)) continue;
      if (chat) this.records.set(id, chat);
      else this.records.delete(id);
    }
    const localIds = new Set(local.map((entry) => entry.id));
    this.publish(
      [...local, ...loaded.filter((entry) => !this.deleted.has(entry.id) && !localIds.has(entry.id))].sort(
        (a, b) => (b.updated?.getTime() ?? 0) - (a.updated?.getTime() ?? 0),
      ),
    );
  };

  private discardRecord(id: string): void {
    this.records.delete(id);
    this.loading.delete(id);
  }

  private put(chat: Chat): void {
    this.records.set(chat.id, chat);
    const summary = chatEntry(chat);
    const previous = this.snapshot.chats.find((item) => item.id === chat.id);
    const sameEntry = previous && JSON.stringify(previous) === JSON.stringify(summary);
    this.publish(
      sameEntry
        ? undefined
        : previous
          ? this.snapshot.chats.map((item) => (item.id === chat.id ? summary : item))
          : [summary, ...this.snapshot.chats],
    );
  }

  /** Adopt remote manifests while preserving edits still waiting for a durable save. */
  applyRemoteChats = (remote: Chat[]): void => {
    const protectedIds = new Set(
      this.snapshot.chats.filter((chat) => this.queue.hasPending(chat.id)).map((chat) => chat.id),
    );
    for (const id of this.edits.keys()) protectedIds.add(id);
    const visible = remote.filter((chat) => !this.deleted.has(chat.id) && !protectedIds.has(chat.id));
    const remoteIds = new Set(visible.map((chat) => chat.id));
    for (const id of new Set([...this.records.keys(), ...this.loading.keys()])) {
      if (!protectedIds.has(id) && !remoteIds.has(id)) this.discardRecord(id);
    }
    for (const chat of visible) {
      if (this.records.has(chat.id) || this.loading.has(chat.id)) this.records.set(chat.id, chat);
    }
    const local = this.snapshot.chats.filter((chat) => protectedIds.has(chat.id));
    this.publish(
      [...local, ...visible.map(chatEntry)].sort((a, b) => (b.updated?.getTime() ?? 0) - (a.updated?.getTime() ?? 0)),
      true,
    );
  };

  loadChat = (id: string): Promise<Chat> => {
    if (this.deleted.has(id)) return Promise.reject(new Error(`Chat ${id} was deleted`));
    const cached = this.records.get(id);
    if (cached) return Promise.resolve(cached);
    const pending = this.loading.get(id);
    if (pending) return pending;
    const promise = this.storage
      .load(id)
      .then((loaded) => {
        if (this.deleted.has(id) || this.loading.get(id) !== promise) throw new Error(`Chat ${id} was deleted`);
        if (!loaded) throw new Error(`Chat ${id} could not be found`);
        const current = this.records.get(id);
        if (current) return current;
        const chat = (this.edits.get(id) ?? []).reduce((current, edit) => edit(current), loaded);
        this.put(chat);
        return chat;
      })
      .finally(() => {
        if (this.loading.get(id) === promise) this.loading.delete(id);
      });
    this.loading.set(id, promise);
    return promise;
  };

  createChat = async (id: string = crypto.randomUUID()): Promise<Chat> => {
    const chat: Chat = { id, created: new Date(), updated: new Date(), model: null, messages: [] };
    this.creating.set(id, chat);
    this.put(chat);
    this.scheduleSave(id);
    await this.queue.flushRecord(chat.id);
    if (this.deleted.has(chat.id)) throw new Error(`Chat ${chat.id} was deleted`);
    return this.records.get(chat.id) ?? chat;
  };

  updateChat = (id: string, updater: (chat: Chat) => Partial<Chat>, options?: { preserveDates?: boolean }): void => {
    if (this.deleted.has(id)) return;
    const updated = new Date();
    let patch: Partial<Chat> | undefined;
    let transcriptBase: Chat["messages"] | undefined;
    const edit: StoredChatEdit = (chat, onTranscriptEdit) => {
      if (!patch) {
        patch = updater(chat);
        // A replacement transcript belongs to the version it was built from.
        // Field-only edits can keep the base of the latest saved transcript.
        if ("messages" in patch && !("baseSeq" in patch)) patch = { ...patch, baseSeq: chat.baseSeq };
        if (patch.messages) transcriptBase = chat.messages;
      }
      if (transcriptBase) onTranscriptEdit?.(transcriptBase);
      return { ...chat, ...patch, id, ...(options?.preserveDates ? {} : { updated }) };
    };
    this.edits.set(id, [...(this.edits.get(id) ?? []), edit]);
    const cached = this.records.get(id);
    if (cached) this.put(edit(cached));
    this.scheduleSave(id);
  };

  private scheduleSave(id: string): void {
    this.queue.schedule(id, async () => {
      const creating = this.creating.get(id);
      const saving = this.edits.get(id) ?? [];
      if (!creating && !saving.length) return;
      const applyEdits: StoredChatEdit = (chat, onTranscriptEdit) =>
        saving.reduce((value, apply) => apply(value, onTranscriptEdit), chat);
      let saved: Chat | undefined;
      if (creating) {
        saved = applyEdits(creating);
        await this.storage.store(saved);
        if (this.creating.get(id) !== creating) return;
        this.creating.delete(id);
      } else {
        saved = await this.storage.update(id, applyEdits);
        const cached = this.records.get(id);
        let transcriptEdit = false;
        if (!saved && cached) applyEdits(cached, () => (transcriptEdit = true));
        // New messages queued before another tab or device deleted the chat recreate it.
        if (!saved && transcriptEdit && cached && !this.deleted.has(id)) {
          await this.storage.store(cached);
          saved = cached;
        }
      }
      const queued = this.edits.get(id) ?? [];
      if (this.deleted.has(id) || (saving.length && queued[0] !== saving[0])) return;
      const remaining = queued.slice(saving.length);
      if (remaining.length) this.edits.set(id, remaining);
      else this.edits.delete(id);
      if (saved) this.put(remaining.reduce((value, apply) => apply(value), saved));
      else {
        this.discardRecord(id);
        this.publish(this.snapshot.chats.filter((entry) => entry.id !== id));
      }
    });
  }

  deleteChat = async (id: string): Promise<void> => {
    this.deleted.add(id);
    this.creating.delete(id);
    this.edits.delete(id);
    this.discardRecord(id);
    this.publish(this.snapshot.chats.filter((chat) => chat.id !== id));
    this.queue.schedule(id, () => this.storage.remove(id));
    await this.queue.flushRecord(id);
  };

  /** Search manifests only after a query; never read or cache attachment bytes. */
  searchChats = async (query: string, signal: AbortSignal): Promise<Map<string, ChatSearchMatch>> => {
    const trimmed = query.trim();
    const normalized = trimmed.toLowerCase();
    const matches = new Map<string, ChatSearchMatch>();
    signal.throwIfAborted();
    if (!normalized) return matches;
    for (const summary of this.snapshot.chats) {
      signal.throwIfAborted();
      if (this.deleted.has(summary.id)) continue;
      let chat = this.records.get(summary.id);
      if (!chat) chat = await this.storage.load(summary.id);
      signal.throwIfAborted();
      // An edit/delete may have landed during the read. Prefer current memory.
      chat = this.records.get(summary.id) ?? chat;
      if (this.deleted.has(summary.id) || !chat) continue;
      // Prefer a passage even when the title also matches.
      const match = firstMessageMatch(chat.messages, trimmed);
      const title = [chat.customTitle, chat.title].find((title) => title?.toLowerCase().includes(normalized));
      if (match) matches.set(summary.id, match);
      else if (title) matches.set(summary.id, { excerpt: searchExcerpt(title, trimmed) });
    }
    return new Map([...matches].filter(([id]) => !this.deleted.has(id)));
  };
}
