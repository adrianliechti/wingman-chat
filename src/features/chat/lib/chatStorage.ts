import { stashPendingDeletion } from "@/shared/lib/chatSync";
import {
  chatDraftPath,
  chatRetentionCutoff,
  completeChatIndexRepair,
  hasStoredChatDraft,
  isBackupActivated,
  keepLegacyRecord,
  legacyChatPath,
  localChatPath,
  pendingChatIndexRepairs,
  readChatHistory,
  readLocalChat,
  targetPath,
  withChatTarget,
  writeLocalChatSnapshotUnlocked,
  writeNativeChatSnapshotUnlocked,
} from "@/shared/lib/localChats";
import { getConfig } from "@/shared/config";
import {
  collectLegacyChatBlobIds,
  isLegacyStoredChat,
  normalizeStoredChat,
  type LegacyStoredChat,
} from "@/shared/lib/chatMigration";
import * as opfs from "@/shared/lib/opfs";
import { withPersistenceLock } from "@/shared/lib/persistence";
import { publishPeerStorageChanges, publishStorageChanges } from "@/shared/lib/storageChanges";
import type { Chat, ChatEntry } from "@/shared/types/chat";

export function chatEntry(chat: ChatEntry): ChatEntry {
  const { id, projectId, title, customTitle, customIndex, created, updated } = chat;
  return { id, projectId, title, customTitle, customIndex, created, updated };
}

export async function storeChat(chat: Chat): Promise<void> {
  await withPersistenceLock("collection:chats", () =>
    withChatTarget(chat.id, async () => writeChat(await opfs.extractChatBlobs(chat))),
  );
  publishPeerStorageChanges([localChatPath(chat.id)]);
}

export type StoredChatEdit = (chat: Chat, onTranscriptEdit?: (base: Chat["messages"]) => void) => Chat;

export async function updateStoredChat(id: string, edit: StoredChatEdit): Promise<Chat | undefined> {
  let copyId: string | undefined;
  const saved = await withPersistenceLock("collection:chats", () =>
    withChatTarget(id, async () => {
      const current = await loadChat(id, false);
      if (!current) return undefined;
      let base: Chat["messages"] | undefined;
      const next = edit(current, (messages) => (base ??= messages));
      const stored = await opfs.extractChatBlobs(next);
      if (
        base &&
        !opfs.isTranscriptPrefix(current.messages, base) &&
        !opfs.isTranscriptPrefix(current.messages, stored.messages)
      ) {
        // In-memory transcripts can carry data URLs for attachments already stored as blob references.
        const viewed = await opfs.extractChatBlobs({ ...current, messages: base });
        if (!opfs.isTranscriptPrefix(current.messages, viewed.messages)) {
          const previous = await opfs.extractChatBlobs(current);
          const conflictId = await opfs.conflictChatId(JSON.stringify(["local", id, previous.messages]));
          await withChatTarget(conflictId, async () => {
            if (!(await opfs.fileExists(localChatPath(conflictId)))) {
              await writeChat(await opfs.copyConflictedChat(previous, conflictId));
            }
          });
          copyId = conflictId;
          stored.baseSeq = next.baseSeq = current.baseSeq;
        }
      }
      await writeChat(stored);
      return next;
    }),
  );
  if (saved) publishPeerStorageChanges([localChatPath(id)]);
  if (copyId) publishStorageChanges([localChatPath(copyId)]);
  return saved;
}

async function writeChat(stored: opfs.StoredChat): Promise<void> {
  // Commit the shared pending target first so interrupted native writes
  // remain recoverable locally and when online sync resumes.
  const pending = getConfig().store && ((await isBackupActivated()) || (await opfs.fileExists(targetPath(stored.id))));
  if (pending) await writeLocalChatSnapshotUnlocked(stored, true);
  else await writeNativeChatSnapshotUnlocked(stored);
  // The confirmed backup version may reference attachments this edit
  // dropped; a conflicted copy or adopted baseline still needs them.
  try {
    const legacy = await opfs.readJson<unknown>(legacyChatPath(stored.id));
    await opfs.deleteUnreferencedChatBlobs(stored, collectLegacyChatBlobIds(legacy), async () => {
      const synced = (await readChatHistory(stored.id))?.chat;
      return synced ? opfs.collectChatBlobIds(synced) : [];
    });
  } catch (error) {
    console.warn("Chat blob cleanup failed:", error);
  }
}

async function removeChatFiles(id: string): Promise<void> {
  if (getConfig().store || (await opfs.fileExists("_sync/state.json"))) await stashPendingDeletion(id);
  await opfs.deleteDirectory(`chats/${id}`);
  await opfs.deleteFile(`chats/${id}.json`);
  await opfs.removeIndexEntry("chats", id);
  await completeChatIndexRepair(id);
  await withPersistenceLock("collection:drafts", () => opfs.deleteDirectory(chatDraftPath(id)));
}

export async function removeChat(id: string): Promise<void> {
  await withPersistenceLock("collection:chats", () => removeChatFiles(id));
  publishPeerStorageChanges([localChatPath(id)]);
}

export { legacyChatPath };

export async function loadChat(id: string, hydrateBlobs = true): Promise<Chat | undefined> {
  const native = await opfs.readJson<opfs.StoredChat | LegacyStoredChat>(`chats/${id}/chat.json`);
  const raw = native ?? (await opfs.readJson<opfs.StoredChat | LegacyStoredChat>(`chats/${id}.json`));
  if (!raw || typeof raw !== "object") return readLocalChat(id, hydrateBlobs);
  const version: unknown = raw.version;
  if (version !== undefined && version !== opfs.STORED_CHAT_VERSION)
    throw new Error(`Unsupported chat record version: ${JSON.stringify(version)}`);
  const record = { ...raw, id };
  const stored = normalizeStoredChat(record);
  if (isLegacyStoredChat(raw) || stored !== record) await keepLegacyRecord(id, raw);
  if (!opfs.isStoredChat(stored)) throw new Error(`Invalid chat record: ${id}`);
  const pending = await opfs.fileExists(`chats/${id}/target.json`);
  if (pending || (await opfs.fileExists(`chats/${id}/history.jsonl`))) {
    const mirror = await readLocalChat(id, hydrateBlobs, native);
    if (mirror && (pending || (mirror.updated?.getTime() ?? 0) > (stored.updated ? Date.parse(stored.updated) : 0)))
      return mirror;
  }
  return hydrateBlobs ? opfs.rehydrateChatBlobs(stored) : opfs.restoreChatManifest(stored);
}

export async function loadChatIndex(): Promise<ChatEntry[]> {
  return withPersistenceLock("collection:chats", async () => {
    const index = await opfs.readIndex("chats");
    const [directories, files] = await Promise.all([opfs.listDirectories("chats"), opfs.listFiles("chats")]);
    const ids = new Set([
      ...directories,
      ...files.filter((file) => file !== "index.json" && file.endsWith(".json")).map((file) => file.slice(0, -5)),
    ]);
    const entries = new Map(index.filter((entry) => ids.has(entry.id)).map((entry) => [entry.id, entry]));
    const repairs = await pendingChatIndexRepairs();
    for (const id of repairs) ids.add(id);
    // Ordinary startup reads metadata only. Read transcripts only for missing
    // index entries or commits whose snapshot/index projection was interrupted.
    for (const id of ids) {
      if (entries.has(id) && !repairs.has(id)) continue;
      try {
        await withChatTarget(id, async () => {
          const chat = await loadChat(id, false);
          if (chat) {
            const entry = {
              ...chatEntry(chat),
              created: chat.created?.toISOString(),
              updated: (chat.updated ?? chat.created ?? new Date(0)).toISOString(),
            };
            await opfs.upsertIndexEntry("chats", entry);
            entries.set(id, entry);
          } else entries.delete(id);
          await completeChatIndexRepair(id);
        });
      } catch (error) {
        console.warn(`Could not recover chat index entry ${id}:`, error);
      }
    }
    const cutoff = chatRetentionCutoff(getConfig().chat?.retentionDays);
    const summaries: ChatEntry[] = [];
    for (const entry of entries.values()) {
      let summary: ChatEntry = {
        ...entry,
        created: entry.created ? new Date(entry.created) : null,
        updated: entry.updated ? new Date(entry.updated) : null,
      };
      // Only retention candidates need a manifest read. Verify the saved date
      // before deletion: an interrupted index update can leave an older date.
      // Online retention runs after reconciliation, when another device's newer
      // timestamp is known. Startup must not expire a stale offline snapshot.
      if (!getConfig().store && cutoff && summary.updated && summary.updated < cutoff) {
        try {
          const chat = await loadChat(entry.id, false);
          if (!chat) continue;
          if (chat.updated && chat.updated < cutoff && !(await hasStoredChatDraft(entry.id))) {
            await removeChatFiles(entry.id);
            continue;
          }
          summary = chatEntry(chat);
        } catch (error) {
          console.error(`Could not check retention for chat ${entry.id}:`, error);
        }
      }
      summaries.push(summary);
    }
    return summaries.sort((a, b) => (b.updated?.getTime() ?? 0) - (a.updated?.getTime() ?? 0));
  });
}
