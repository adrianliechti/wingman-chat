import { SyncProgressTracker, type SyncProgress } from "./syncProgress";
import {
  isBackupSessionCurrent,
  MAX_BACKUP_OBJECT_BYTES,
  withBackupStorage,
  WorkspaceOwnerError,
} from "./backupLifecycle";
import { withPersistenceLock } from "./persistence";
import { publishStorageChanges } from "./storageChanges";
/**
 * Whole-OPFS file sync with client-side encryption.
 *
 * Complements ChatSync: chats stay on the fine-grained event-log model,
 * everything else in OPFS (agents, skills, notebooks, repositories,
 * images, profile.json, …) syncs here as encrypted files. Each file is
 * addressed on the server by sha256(path) and stored as one opaque
 * envelope whose plaintext carries the real path + mtime, so the server
 * can test guesses for common paths against the unkeyed hashes.
 *
 * Change tracking is event-driven: every OPFS write/delete funnels
 * through opfs-core, which notifies this engine; a debounced flush
 * pushes the changes. A full reconcile at startup (and on manual sync)
 * catches whatever happened while the engine wasn't running. Conflicts
 * resolve last-write-wins by file mtime.
 */

import { areFileBackupsPaused, requireFileBackupReady, BackupPausedError } from "./chatBackupActivity";
import { BackupBusyError } from "./backupBusy";
import { BackupMemoryError, withBackupBuffer } from "./backupMemory";
import * as api from "./storeClient";
import { chatWorkspaceState, keptChatWorkspaces, releaseChatWorkspace } from "./chatSync";
import {
  chatWorkspaceOf,
  fileDigest,
  FILE_SYNC_STATE_PATH,
  isArtifactRevisionIndex,
  type FileEntry,
  type FileSyncState,
} from "./fileSyncStorage";
import { localChatPath } from "./localChats";
import { type RootKey, decryptFile, encryptFile } from "./crypto";
import {
  fileExists,
  getRoot,
  type IndexEntry,
  onOpfsMutation,
  readBlob,
  readBytes,
  readFileMetadata,
  readJson,
  replaceFileIfUnchanged,
  retryStaleRead,
  writeBlob,
  writeJson,
} from "./opfs-core";

const FLUSH_DEBOUNCE_MS = 2_000;
/** Small files upload together, publishing one backup index update per batch.
 *  The server accepts up to 250 files per batch. */
const BATCH_MAX_FILES = 250;
const BATCH_MAX_BYTES = 16 * 1024 * 1024;
const BATCH_MAX_FILE_BYTES = 4 * 1024 * 1024;

export interface FileSyncActivity {
  progress: SyncProgress[];
  syncing: boolean;
  /** Files with local changes not yet confirmed by the server. */
  pendingCount: number;
  lastSyncAt: string | null; // ISO
  lastError: string | null;
  /** Files kept on this device only, with the reason. */
  localOnly: string[];
}

interface FileHeader {
  path: string;
  mtime: number; // epoch ms of the local file when uploaded
}

interface PreparedDelete {
  path: string;
  entry: FileEntry;
}

interface PreparedUpload {
  path: string;
  id: string;
  entry: FileEntry | undefined;
  header: FileHeader;
  digest: string;
  cipher: Uint8Array;
}

interface LocalVersion {
  version: number;
  mtime?: number;
  digest?: string;
}

type SyncProgressTask = ReturnType<SyncProgressTracker["begin"]>;

function isExcluded(path: string): boolean {
  if (path === "_sync" || path.startsWith("_sync/")) return true;
  if (isArtifactRevisionIndex(path)) return true;
  // Chat manifests and blobs belong to ChatSync.
  if (path === "chats" || path.startsWith("chats/")) return chatWorkspaceOf(path) === undefined;
  return false;
}

async function fileIdFor(path: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function isSafePath(path: string): boolean {
  if (!path || path.startsWith("/")) return false;
  const parts = path.split("/");
  return parts.every((p) => p && p !== "." && p !== "..");
}

// Collection indexes ------------------------------------------------------
//
// `{collection}/index.json` files are shared mutable lists — last-write-
// wins would silently drop an entry when two devices create items in
// parallel. They merge by entry id instead (newer `updated` wins), and
// deletion of backing files propagates independently.

function isCollectionIndex(path: string): boolean {
  return /^[A-Za-z0-9_-]+\/index\.json$/.test(path);
}

function isAgentFileIndex(path: string): boolean {
  return /^agents\/[^/]+\/files\/index\.json$/.test(path);
}

export function mergeIndexEntries(a: IndexEntry[], b: IndexEntry[]): IndexEntry[] {
  const time = (e: IndexEntry) => Date.parse(e.updated ?? "") || 0;
  const byId = new Map<string, IndexEntry>();
  for (const e of [...a, ...b]) {
    if (!e || typeof e.id !== "string") continue;
    const cur = byId.get(e.id);
    if (!cur || time(e) > time(cur)) byId.set(e.id, e);
  }
  return [...byId.values()].sort((x, y) => x.id.localeCompare(y.id));
}

function parseIndex(bytes: Uint8Array): unknown[] | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return Array.isArray(parsed) ? (parsed as IndexEntry[]) : null;
  } catch {
    return null;
  }
}

/** Merge membership; deletion of the backing files still propagates independently. */
function mergeIndexes(path: string, local: Uint8Array, remote: Uint8Array) {
  const localEntries = parseIndex(local);
  const remoteEntries = parseIndex(remote);
  if (!localEntries || !remoteEntries) return undefined;
  let merged: string;
  if (isAgentFileIndex(path)) {
    const ids = [...localEntries, ...remoteEntries];
    if (!ids.every((id) => typeof id === "string")) return undefined;
    merged = JSON.stringify([...new Set(ids)].sort());
  } else {
    merged = JSON.stringify(mergeIndexEntries(localEntries as IndexEntry[], remoteEntries as IndexEntry[]));
  }
  return { bytes: new TextEncoder().encode(merged), changed: merged !== JSON.stringify(remoteEntries) };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/**
 * Sibling path that preserves the losing side of a file conflict. Named after
 * its content, so retrying the same conflict reuses the copy.
 */
async function conflictedCopyPath(path: string, bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  const tag = Array.from(new Uint8Array(digest).slice(0, 4), (b) => b.toString(16).padStart(2, "0")).join("");
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  return `${dir}${base} (conflicted copy ${tag})${ext}`;
}

/** Scan the OPFS tree (minus excludes) into path → mtime. */
async function scanLocalTree(): Promise<Map<string, number>> {
  const out = new Map<string, number>();

  async function scan(dirPath: string, handle: FileSystemDirectoryHandle): Promise<void> {
    for await (const [name, entry] of handle.entries()) {
      const path = dirPath ? `${dirPath}/${name}` : name;
      if (entry.kind === "file") {
        if (isExcluded(path)) continue;
        try {
          const file = await (entry as FileSystemFileHandle).getFile();
          out.set(path, file.lastModified);
        } catch (error) {
          // Listed entries can vanish or be replaced by a concurrent writer before getFile().
          if (!(error instanceof DOMException) || error.name !== "NotFoundError") throw error;
          const meta = await readFileMetadata(path);
          if (meta?.lastModified !== undefined) out.set(path, meta.lastModified);
        }
      } else {
        // Traverse chat ancestors to reach workspace files without scanning logs/blobs.
        const chatAncestor = path === "chats" || /^chats\/[^/]+$/.test(path);
        if (!chatAncestor && isExcluded(`${path}/`)) continue;
        await scan(path, entry as FileSystemDirectoryHandle);
      }
    }
  }

  await scan("", await getRoot());
  return out;
}

class FileTooLargeError extends Error {}

export class FileSync {
  private state: FileSyncState;
  private readonly userId: string;
  private readonly accountId: string;
  private readonly dek: RootKey;

  /** Paths with local changes awaiting push. */
  private dirty = new Set<string>();
  private localOnly = new Map<string, string>();
  private removedDirectories = new Set<string>();
  private restoredPaths = new Set<string>();
  private mutationVersion = new Map<string, number>();
  private versionForPath(path: string, versions = this.mutationVersion): number {
    const parts = path.split("/");
    let version = 0;
    for (let i = 1; i <= parts.length; i++) version += versions.get(parts.slice(0, i).join("/")) ?? 0;
    return version;
  }
  /** Paths currently being written from remote — their mutations are ours. */
  private applying = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private operation: Promise<void> = Promise.resolve();
  private serialize(operation: () => Promise<void>): Promise<void> {
    const run = () =>
      withBackupStorage(() =>
        withPersistenceLock(`file-sync:${this.userId}`, async () => {
          if (!isBackupSessionCurrent()) return;
          const state = await readJson<FileSyncState>(FILE_SYNC_STATE_PATH);
          if (state && state.userId !== this.userId)
            throw new Error("The local backup account changed. Reload before syncing.");
          this.state = state ?? { userId: this.userId, entries: {} };
          this.remoteChats = undefined;
          for (const directory of this.removedDirectories) {
            for (const path of Object.keys(this.state.entries)) {
              if (path.startsWith(`${directory}/`)) this.dirty.add(path);
            }
          }
          this.removedDirectories.clear();
          try {
            await operation();
          } finally {
            if (this.restoredPaths.size) {
              publishStorageChanges([...this.restoredPaths]);
              this.restoredPaths.clear();
            }
          }
        }),
      );
    const result = this.operation.then(run, run);
    this.operation = result.catch(() => {});
    return result;
  }
  private unsubMutations: (() => void) | null = null;
  /** Cleared when the server lacks batch uploads. */
  private batchUploads = true;
  /** Cleared when the server lacks batch deletes. */
  private batchDeletes = true;
  /** Remote applies that failed during the current fullSync. */
  private applyFailures = 0;
  /** A successful upload alone cannot clear an incomplete deletion check. */
  private verificationFailed = false;

  private activity: FileSyncActivity = {
    syncing: false,
    pendingCount: 0,
    lastSyncAt: null,
    lastError: null,
    localOnly: [],
    progress: [],
  };
  private progress = new SyncProgressTracker(() => this.setActivity({}));
  private activityListeners = new Set<(a: FileSyncActivity) => void>();

  private constructor(userId: string, accountId: string, dek: RootKey, state: FileSyncState) {
    this.userId = userId;
    this.accountId = accountId;
    this.dek = dek;
    this.state = state;
  }

  /** accountId is the keystore ID bound into ciphertext. */
  static async create(opts: { userId: string; accountId: string; dek: RootKey }): Promise<FileSync> {
    const state = await readJson<FileSyncState>(FILE_SYNC_STATE_PATH);
    if (state && state.userId !== opts.userId) throw new WorkspaceOwnerError();
    return new FileSync(opts.userId, opts.accountId, opts.dek, state ?? { userId: opts.userId, entries: {} });
  }

  /** Watch sync activity (in-flight, pending count, last sync, last error). */
  subscribeActivity(fn: (a: FileSyncActivity) => void): () => void {
    this.activityListeners.add(fn);
    fn(this.activity);
    return () => this.activityListeners.delete(fn);
  }

  private setActivity(patch: Partial<Omit<FileSyncActivity, "syncing" | "progress" | "localOnly">>): void {
    const progress = this.progress.snapshot;
    this.activity = {
      ...this.activity,
      pendingCount: this.dirty.size,
      localOnly: [...this.localOnly.values()],
      ...patch,
      progress,
      syncing: progress.length > 0,
    };
    for (const l of this.activityListeners) l(this.activity);
  }

  /** Begin watching OPFS mutations and kick off the initial reconcile. */
  start(): void {
    if (this.unsubMutations) return;
    this.unsubMutations = onOpfsMutation((path, kind) => {
      if (this.applying.has(path)) return;
      if (kind === "delete-dir") {
        this.removedDirectories.add(path);
        this.mutationVersion.set(path, (this.mutationVersion.get(path) ?? 0) + 1);
        // Expand over known paths; files never synced need no tombstone.
        const prefix = path ? `${path}/` : "";
        for (const known of new Set([...Object.keys(this.state.entries), ...this.dirty])) {
          if (known.startsWith(prefix)) {
            this.dirty.add(known);
          }
        }
      } else {
        if (isExcluded(path)) return;
        this.mutationVersion.set(path, (this.mutationVersion.get(path) ?? 0) + 1);
        this.dirty.add(path);
      }
      this.setActivity({});
      this.scheduleFlush();
    });
    void this.fullSync().catch((err) => console.warn("fileSync: initial reconcile failed", err));
  }

  stop(): void {
    this.unsubMutations?.();
    this.unsubMutations = null;
    if (this.flushTimer) clearTimeout(this.flushTimer);
  }

  private scheduleFlush(delayMs = FLUSH_DEBOUNCE_MS): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => void this.flushDirty(), delayMs);
  }

  /** Push every dirty path (uploads, deletions, conflict resolution). */
  flushDirty(): Promise<void> {
    return this.serialize(() => this.flushDirtyUnlocked());
  }

  private async flushDirtyUnlocked(): Promise<void> {
    if (areFileBackupsPaused()) return;
    try {
      await this.restoreCancelledDeletions();
    } catch (err) {
      if (err instanceof BackupBusyError) this.scheduleFlush(err.retryAfterMs);
      return;
    }
    const paths = Array.from(this.dirty);
    const progress = this.progress.begin("backup", paths.length);
    let batch: PreparedUpload[] = [];
    let batchBytes = 0;
    let deletes: PreparedDelete[] = [];
    let stopped = false;
    try {
      for (const path of paths) {
        if (areFileBackupsPaused()) {
          stopped = true;
          break;
        }
        this.dirty.delete(path);
        const deletion = this.batchDeletes && paths.length > 1 ? await this.prepareBatchDelete(path) : undefined;
        if (deletion) {
          deletes.push(deletion);
          if (deletes.length < BATCH_MAX_FILES) continue;
          const pending = deletes;
          deletes = [];
          if (!(await this.deleteBatch(pending, progress))) {
            stopped = true;
            break;
          }
          continue;
        }
        const prepared = this.batchUploads && paths.length > 1 ? await this.prepareBatchUpload(path) : undefined;
        if (!prepared) {
          if (!(await this.syncPath(path, progress))) {
            stopped = true;
            break;
          }
          continue;
        }
        batch.push(prepared);
        batchBytes += prepared.cipher.byteLength;
        if (batch.length < BATCH_MAX_FILES && batchBytes < BATCH_MAX_BYTES) continue;
        const pending = batch;
        batch = [];
        batchBytes = 0;
        if (!(await this.uploadBatch(pending, progress))) {
          stopped = true;
          break;
        }
      }
      if (stopped || areFileBackupsPaused()) {
        for (const item of [...batch, ...deletes]) this.dirty.add(item.path);
      } else {
        if (batch.length && !(await this.uploadBatch(batch, progress))) stopped = true;
        if (stopped) for (const item of deletes) this.dirty.add(item.path);
        else if (deletes.length) await this.deleteBatch(deletes, progress);
      }
      await this.saveState();
      if (this.dirty.size === 0 && !this.verificationFailed) {
        this.setActivity({ lastSyncAt: new Date().toISOString(), lastError: null });
      } else {
        this.setActivity({});
      }
    } finally {
      progress.finish();
    }
  }

  /** Upload one path on its own; returns false when the flush should stop. */
  private async syncPath(path: string, progress: SyncProgressTask): Promise<boolean> {
    try {
      await withBackupBuffer(async () => {
        requireFileBackupReady();
        await this.resolvePath(path);
      });
      this.localOnly.delete(path);
      // Checkpoint each confirmed upload so a reload doesn't re-download it.
      await this.saveState();
      progress.advance();
      return true;
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        // A later edit or full sync marks the file dirty again.
        this.localOnly.set(path, err.message);
        progress.advance();
        return true;
      }
      this.dirty.add(path);
      if (err instanceof BackupPausedError) return false;
      if (err instanceof BackupBusyError || err instanceof BackupMemoryError) {
        this.scheduleFlush(err.retryAfterMs);
        return false;
      }
      this.setActivity({ lastError: err instanceof Error ? err.message : String(err) });
      console.warn(`fileSync: flush failed for ${path}`, err);
      return false;
    }
  }

  /** Encrypt a small file for a batch; anything else (deletions, large files) syncs individually. */
  private async prepareBatchUpload(path: string): Promise<PreparedUpload | undefined> {
    try {
      const meta = await readFileMetadata(path);
      if (!meta || meta.size > BATCH_MAX_FILE_BYTES || (await this.workspaceUploadDeferred(path))) return undefined;
      const entry = this.state.entries[path];
      const id = entry?.id ?? (await fileIdFor(path));
      return await withBackupBuffer(async () => {
        requireFileBackupReady();
        const snapshot = await retryStaleRead(async () => {
          const blob = await readBlob(path);
          if (!blob || blob.size > BATCH_MAX_FILE_BYTES) return undefined;
          return { bytes: new Uint8Array(await blob.arrayBuffer()), mtime: blob.lastModified };
        });
        if (!snapshot) return undefined;
        const header: FileHeader = { path, mtime: snapshot.mtime };
        const digest = await fileDigest(snapshot.bytes);
        const cipher = await encryptFile(this.dek, header, snapshot.bytes, this.accountId, id);
        return { path, id, entry, header, digest, cipher };
      });
    } catch {
      return undefined;
    }
  }

  private remoteChats?: Promise<Map<string, api.ServerChatMeta>>;
  private async remoteChat(chatId: string, fresh = false): Promise<api.ServerChatMeta | undefined> {
    if (fresh || !this.remoteChats) {
      requireFileBackupReady();
      const listing = api.listChats().then((chats) => new Map(chats.map((chat) => [chat.id, chat])));
      this.remoteChats = listing;
      listing.catch(() => {
        if (this.remoteChats === listing) this.remoteChats = undefined;
      });
    }
    return (await this.remoteChats).get(chatId);
  }

  private async chatLivesRemotely(chatId: string, fresh = false): Promise<boolean> {
    const chat = await this.remoteChat(chatId, fresh);
    return !!chat && !chat.deleted;
  }

  private async workspaceUploadDeferred(path: string): Promise<boolean> {
    const chatId = chatWorkspaceOf(path);
    if (chatId === undefined || !(await this.remoteChat(chatId))?.deleted) return false;
    const { pendingEdit, keep } = await chatWorkspaceState(this.userId, chatId);
    // An upload must not mark new local work as backed up before ChatSync
    // has used it to decide whether to recreate the chat.
    return !pendingEdit && keep?.kind !== "reupload";
  }

  private async chatExistsLocally(chatId: string, pendingEdit: boolean): Promise<boolean> {
    return pendingEdit || (await fileExists(localChatPath(chatId)));
  }

  /**
   * How to treat a chat workspace file missing locally but still in the backup.
   * Removing a chat folder deletes its files only once the chat itself is
   * deleted in the backup. If that deletion is pending, wait; if the chat lives
   * on in the backup (its deletion was cancelled), restore the file.
   */
  private async workspaceDeletion(path: string): Promise<"delete" | "defer" | "restore"> {
    const chatId = chatWorkspaceOf(path);
    if (chatId === undefined) return "delete";
    const workspace = await chatWorkspaceState(this.userId, chatId);
    if (workspace.deleting) return "defer";
    // The chat still exists locally: a single file was deleted.
    if (await this.chatExistsLocally(chatId, workspace.pendingEdit)) return "delete";
    return (await this.chatLivesRemotely(chatId)) ? "restore" : "delete";
  }

  /**
   * Restore files removed with a chat whose deletion the server cancelled. Runs
   * before deletions are propagated: once the next pull restores the chat, a
   * missing file would otherwise look like a single deleted file.
   */
  private async restoreCancelledDeletions(): Promise<void> {
    for (const [chatId, keep] of await keptChatWorkspaces(this.userId)) {
      if (keep.kind !== "restore") continue;
      try {
        const workspace = await chatWorkspaceState(this.userId, chatId);
        if (workspace.deleting) continue; // a newer deletion clears the marker
        if (await this.chatLivesRemotely(chatId)) {
          const prefix = `chats/${chatId}/`;
          for (const [path, entry] of Object.entries(this.state.entries)) {
            if (!path.startsWith(prefix) || (await readFileMetadata(path))) continue;
            await this.restoreWorkspaceFile(path, entry, this.versionForPath(path));
          }
          await this.saveState();
        }
        await releaseChatWorkspace(this.userId, chatId, keep.token);
      } catch (err) {
        if (err instanceof BackupPausedError || err instanceof BackupBusyError) throw err;
        console.warn(`fileSync: couldn't restore files of chat ${chatId}`, err);
      }
    }
  }

  /** A path deleted locally since its last sync; a batch propagates it. */
  private async prepareBatchDelete(path: string): Promise<PreparedDelete | undefined> {
    const entry = this.state.entries[path];
    if (!entry) return undefined;
    try {
      // Deferred or restored chat workspace files sync individually.
      if ((await this.workspaceDeletion(path)) !== "delete") return undefined;
      return (await readFileMetadata(path)) ? undefined : { path, entry };
    } catch {
      return undefined;
    }
  }

  /** Propagate several deletions with one index commit; returns false when the flush should stop. */
  private async deleteBatch(items: PreparedDelete[], progress: SyncProgressTask): Promise<boolean> {
    if (items.length === 1) return this.syncPath(items[0].path, progress);
    try {
      requireFileBackupReady();
      // A file another device changed is kept remotely; its edit beats this
      // deletion and comes back with the next restore, as for single deletes.
      await api.deleteFiles(items.map(({ entry }) => ({ id: entry.id, ifMatch: entry.etag })));
    } catch (err) {
      if (err instanceof BackupPausedError || err instanceof BackupBusyError) {
        for (const item of items) this.dirty.add(item.path);
        if (err instanceof BackupBusyError) this.scheduleFlush(err.retryAfterMs);
        return false;
      }
      if (err instanceof api.ServerError && (err.status === 404 || err.status === 405)) {
        // The server predates batch deletes.
        this.batchDeletes = false;
      } else {
        console.warn("fileSync: batch delete failed; retrying files individually", err);
      }
      for (const [index, item] of items.entries()) {
        if (await this.syncPath(item.path, progress)) continue;
        for (const rest of items.slice(index + 1)) this.dirty.add(rest.path);
        return false;
      }
      return true;
    }
    for (const item of items) {
      if (this.state.entries[item.path] === item.entry) delete this.state.entries[item.path];
    }
    try {
      await this.saveState();
    } catch (err) {
      this.setActivity({ lastError: err instanceof Error ? err.message : String(err) });
      console.warn("fileSync: couldn't save backup progress", err);
      return false;
    }
    for (let i = 0; i < items.length; i++) progress.advance();
    return true;
  }

  /** Publish several uploads with one index commit; returns false when the flush should stop. */
  private async uploadBatch(items: PreparedUpload[], progress: SyncProgressTask): Promise<boolean> {
    if (items.length === 1) return this.syncPath(items[0].path, progress);
    let etags: string[];
    try {
      requireFileBackupReady();
      etags = await api.putFiles(
        items.map(({ id, cipher, entry }) => ({
          id,
          data: cipher,
          ...(entry ? { ifMatch: entry.etag } : { ifNoneMatch: "*" as const }),
        })),
      );
    } catch (err) {
      if (err instanceof BackupPausedError || err instanceof BackupBusyError) {
        for (const item of items) this.dirty.add(item.path);
        if (err instanceof BackupBusyError) this.scheduleFlush(err.retryAfterMs);
        return false;
      }
      if (err instanceof api.ServerError && (err.status === 404 || err.status === 405)) {
        // The server predates batch uploads.
        this.batchUploads = false;
      } else {
        console.warn("fileSync: batch upload failed; retrying files individually", err);
      }
      // Individual uploads resolve conflicts and report errors per file.
      for (const [index, item] of items.entries()) {
        if (await this.syncPath(item.path, progress)) continue;
        for (const rest of items.slice(index + 1)) this.dirty.add(rest.path);
        return false;
      }
      return true;
    }
    for (const [index, item] of items.entries()) {
      this.state.entries[item.path] = {
        id: item.id,
        etag: etags[index],
        mtime: item.header.mtime,
        digest: item.digest,
      };
      this.localOnly.delete(item.path);
    }
    try {
      await this.saveState();
    } catch (err) {
      this.setActivity({ lastError: err instanceof Error ? err.message : String(err) });
      console.warn("fileSync: couldn't save backup progress", err);
      return false;
    }
    for (let i = 0; i < items.length; i++) progress.advance();
    return true;
  }

  /** Full reconcile: local tree vs state vs server listing. */
  private fullSyncInFlight: Promise<void> | null = null;

  async fullSync(): Promise<void> {
    if (this.fullSyncInFlight) return this.fullSyncInFlight;
    this.fullSyncInFlight = this.serialize(() => this.reconcile()).finally(() => {
      this.fullSyncInFlight = null;
    });
    return this.fullSyncInFlight;
  }

  private async reconcile(): Promise<void> {
    if (areFileBackupsPaused()) {
      const preparing = this.progress.begin("backup");
      try {
        const local = await scanLocalTree();
        for (const [path, mtime] of local) {
          if (this.state.entries[path]?.mtime !== mtime) this.dirty.add(path);
        }
        for (const path of Object.keys(this.state.entries)) {
          if (!local.has(path)) this.dirty.add(path);
        }
      } finally {
        preparing.finish();
      }
      await this.flushDirtyUnlocked();
      return;
    }
    const progress = this.progress.begin("restore");
    this.applyFailures = 0;
    try {
      const versions = new Map(this.mutationVersion);
      // Markers present now; this reconcile may release them afterwards.
      const kept = await keptChatWorkspaces(this.userId);
      const [local, remote] = await Promise.all([scanLocalTree(), api.listFiles()]);
      this.verificationFailed = false;
      const remoteIds = new Set(remote.map(({ id }) => id));
      const stateById = new Map(Object.entries(this.state.entries).map(([path, e]) => [e.id, { path, entry: e }]));

      // Local changes and deletions → dirty (pushed below).
      for (const [path, mtime] of local) {
        const entry = this.state.entries[path];
        if (!entry || entry.mtime !== mtime) this.dirty.add(path);
      }
      for (const path of Object.keys(this.state.entries)) {
        if (!local.has(path)) this.dirty.add(path);
      }

      // Count only remote files that need downloading or reconciliation.
      const changed = remote.filter((meta) => stateById.get(meta.id)?.entry.etag !== meta.etag);
      progress.setTotal(changed.length);
      for (const meta of changed) {
        const failuresBefore = this.applyFailures;
        const known = stateById.get(meta.id);
        if (!known) {
          await this.applyRemote(meta.id, local, versions);
        } else if (this.dirty.has(known.path) || local.get(known.path) !== known.entry.mtime) {
          // Both sides changed — LWW inside resolvePath (it downloads and
          // compares mtimes on CAS conflict).
          this.dirty.add(known.path);
        } else {
          await this.applyRemote(meta.id, local, versions);
        }
        if (this.applyFailures === failuresBefore) {
          await this.saveState();
          progress.advance();
        }
      }

      // The listing may predate a recreation. Recheck absent files once against the current index.
      let current: Promise<{ live: Set<string>; deleted?: Set<string> } | undefined> | undefined;
      const currentState = async (id: string) => {
        current ??= api.listFileStates().then(
          ({ files, deleted }) => ({ live: new Set(files.map((file) => file.id)), deleted }),
          (error) => {
            console.warn("fileSync: couldn't recheck the backup listing", error);
            this.verificationFailed = true;
            return undefined;
          },
        );
        const state = await current;
        if (!state) return "unconfirmed";
        if (state.live.has(id)) return "retry";
        if (!state.deleted) return "unconfirmed";
        return state.deleted.has(id) ? "deleted" : "missing";
      };

      for (const [path, entry] of Object.entries(this.state.entries)) {
        if (remoteIds.has(entry.id)) {
          if (!this.dirty.has(path)) this.localOnly.delete(path);
          continue;
        }
        const localMtime = local.get(path);
        const workspace = localMtime === undefined ? "apply" : await this.workspaceRestoreDecision(path);
        if (workspace === "defer") continue;
        if (workspace === "reupload") {
          // Another device deleted the chat, but local edits recreate it:
          // upload its files again rather than deleting them here.
          this.dirty.add(path);
        } else if (localMtime !== undefined && localMtime === entry.mtime && !this.dirty.has(path)) {
          const version = this.versionForPath(path, versions);
          if (this.versionForPath(path) !== version) {
            this.dirty.add(path);
            continue;
          }
          const state = await currentState(entry.id);
          if (state === "retry") continue;
          if (state === "unconfirmed") {
            this.localOnly.set(path, `${path}: The server could not confirm this file's backup state.`);
            continue;
          }
          this.localOnly.delete(path);
          if (state === "missing") {
            // The server lost the file without recording a deletion. Repair the backup
            // through the normal conditional-create path, keeping the local bytes.
            delete this.state.entries[path];
            this.dirty.add(path);
            continue;
          }
          if (!(await this.replaceLocal(path, { version, mtime: localMtime, digest: entry.digest }))) {
            this.dirty.add(path);
            continue;
          }
          delete this.state.entries[path];
          if (this.versionForPath(path) === version) this.dirty.delete(path);
          else this.dirty.add(path);
        } else if (localMtime === undefined) {
          // Gone on both sides.
          delete this.state.entries[path];
          this.localOnly.delete(path);
          const untouched = this.versionForPath(path) === this.versionForPath(path, versions);
          if (untouched && !(await readFileMetadata(path))) this.dirty.delete(path);
          else this.dirty.add(path);
        }
        // else: locally modified after our last sync — keep it; the dirty
        // push below re-uploads it.
      }

      await this.saveState();
      progress.finish(); // the upload below reports its own progress
      await this.flushDirtyUnlocked();

      // A recreated workspace is settled once its files are uploaded and the
      // chat lives in the backup again; deletions sent later by the device that
      // deleted it then see the live chat and restore instead. A chat deleted
      // again needs no marker either.
      for (const [chatId, keep] of kept) {
        if (keep.kind !== "reupload") continue;
        const prefix = `chats/${chatId}/`;
        if ([...this.dirty].some((path) => path.startsWith(prefix))) continue;
        const workspace = await chatWorkspaceState(this.userId, chatId);
        if (workspace.pendingEdit) continue;
        const live = await this.chatLivesRemotely(chatId, true);
        if (live || !(await this.chatExistsLocally(chatId, false))) {
          await releaseChatWorkspace(this.userId, chatId, keep.token);
        }
      }

      if (this.verificationFailed) {
        throw new Error("Could not verify file deletions in the backup. Local copies were kept. Retry sync.");
      }
      if (this.applyFailures > 0) {
        throw new Error(
          `${this.applyFailures} backup ${this.applyFailures === 1 ? "file" : "files"} could not be restored. Retry after checking the backup.`,
        );
      }
    } catch (err) {
      this.setActivity({ lastError: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      progress.finish();
    }
  }

  // internals -------------------------------------------------------------

  /** Bring one path in sync: upload, delete remotely, or adopt remote. */
  private async resolvePath(path: string): Promise<void> {
    const version = this.versionForPath(path);
    const entry = this.state.entries[path];
    const meta = await readFileMetadata(path);

    if (!meta) {
      // Locally deleted. Propagate unless the file was never synced.
      if (entry) {
        const decision = await this.workspaceDeletion(path);
        if (decision === "defer") {
          // Its chat's deletion may still be cancelled by newer work on another
          // device. Keep the backup copy until the server decides.
          this.dirty.add(path);
          return;
        }
        if (decision === "restore") {
          await this.restoreWorkspaceFile(path, entry, version);
          return;
        }
        requireFileBackupReady();
        try {
          await api.deleteFile(entry.id, { ifMatch: entry.etag });
        } catch (err) {
          // Another device changed the file after our last sync. Its edit beats
          // this deletion and comes back with the next restore.
          if (!(err instanceof api.ServerError) || err.status !== 412) throw err;
        }
        delete this.state.entries[path];
      }
      return;
    }

    if (await this.workspaceUploadDeferred(path)) {
      this.dirty.add(path);
      return;
    }

    if (meta.size > MAX_BACKUP_OBJECT_BYTES) {
      throw new FileTooLargeError(`${path} exceeds the 256 MiB backup limit.`);
    }
    const snapshot = await retryStaleRead(async () => {
      const blob = await readBlob(path);
      if (!blob) return undefined;
      // A write may have replaced the file since the metadata check.
      if (blob.size > MAX_BACKUP_OBJECT_BYTES) {
        throw new FileTooLargeError(`${path} exceeds the 256 MiB backup limit.`);
      }
      return { bytes: new Uint8Array(await blob.arrayBuffer()), mtime: blob.lastModified };
    });
    if (!snapshot) return;
    const { bytes, mtime } = snapshot;

    const id = entry?.id ?? (await fileIdFor(path));
    const header: FileHeader = { path, mtime };
    const digest = await fileDigest(bytes);
    const expected = { mtime, version, digest };
    const cipher = await encryptFile(this.dek, header, bytes, this.accountId, id);

    try {
      requireFileBackupReady();
      const etag = await api.putFile(id, cipher, entry ? { ifMatch: entry.etag } : { ifNoneMatch: "*" });
      this.state.entries[path] = { id, etag, mtime, digest };
    } catch (err) {
      if (!(err instanceof api.ServerError) || err.status !== 412) throw err;

      // CAS conflict: someone else wrote this file. Last write wins.
      requireFileBackupReady();
      const remote = await api.getFile(id);
      if (!remote) {
        // Deleted remotely, or still listed with its contents lost → re-create.
        requireFileBackupReady();
        const listed = (await api.listFiles()).find((m) => m.id === id);
        requireFileBackupReady();
        const etag = await api.putFile(id, cipher, listed ? { ifMatch: listed.etag } : { ifNoneMatch: "*" });
        this.state.entries[path] = { id, etag, mtime, digest };
        return;
      }
      const decrypted = await decryptFile<FileHeader>(this.dek, remote.data, this.accountId, id);

      // Collection indexes merge instead of LWW — parallel devices adding
      // entries must not clobber each other's additions.
      if (isCollectionIndex(path) || isAgentFileIndex(path)) {
        const merged = mergeIndexes(path, bytes, decrypted.bytes);
        if (merged) {
          const mergedCipher = await encryptFile(
            this.dek,
            { path, mtime: Date.now() },
            merged.bytes,
            this.accountId,
            id,
          );
          try {
            requireFileBackupReady();
            const etag = await api.putFile(id, mergedCipher, { ifMatch: remote.etag });
            await this.writeLocal(path, merged.bytes, id, etag, expected);
          } catch (mergeErr) {
            if (!(mergeErr instanceof api.ServerError) || mergeErr.status !== 412) throw mergeErr;
            this.dirty.add(path); // raced again — re-merge on the next flush
          }
          return;
        }
      }

      // Modification times come from different devices' clocks, so the losing
      // version is kept as a conflicted copy rather than discarded.
      if (header.mtime > decrypted.header.mtime) {
        await this.keepConflictedCopy(path, decrypted.bytes, bytes);
        requireFileBackupReady();
        const etag = await api.putFile(id, cipher, { ifMatch: remote.etag });
        this.state.entries[path] = { id, etag, mtime, digest };
      } else {
        await this.keepConflictedCopy(path, bytes, decrypted.bytes);
        await this.writeLocal(decrypted.header.path, decrypted.bytes, id, remote.etag, expected);
      }
    }
  }

  private async workspaceRestoreDecision(path: string): Promise<"apply" | "defer" | "reupload"> {
    const chatId = chatWorkspaceOf(path);
    if (chatId === undefined) return "apply";
    const workspace = await chatWorkspaceState(this.userId, chatId);
    if (workspace.keep?.kind === "reupload") return "reupload";
    const remote = await this.remoteChat(chatId);
    if (remote && !remote.deleted) return "apply";
    if (workspace.pendingEdit) return "reupload";
    // ChatSync decides whether a deleted chat and its entire workspace survive.
    return remote?.deleted && (await this.chatExistsLocally(chatId, false)) ? "defer" : "apply";
  }

  /** Save the losing side of a conflict next to the file; the copy syncs like any other. */
  private async keepConflictedCopy(path: string, loser: Uint8Array, winner: Uint8Array): Promise<void> {
    if (sameBytes(loser, winner) || isCollectionIndex(path) || !isSafePath(path)) return;
    // Immutable revisions with the same path hold the same content.
    if (/^chats\/[^/]+\/artifact-versions\//.test(path)) return;
    const copy = await conflictedCopyPath(path, loser);
    if (isExcluded(copy) || (await readFileMetadata(copy))) return;
    await writeBlob(copy, new Blob([new Uint8Array(loser)]));
  }

  /** Restore a chat workspace file removed with a chat whose deletion was cancelled. */
  private async restoreWorkspaceFile(path: string, entry: FileEntry, version: number): Promise<void> {
    requireFileBackupReady();
    const remote = await api.getFile(entry.id);
    if (!remote) {
      delete this.state.entries[path];
      return;
    }
    const { header, bytes } = await decryptFile<FileHeader>(this.dek, remote.data, this.accountId, entry.id);
    await this.writeLocal(header.path, bytes, entry.id, remote.etag, { version });
  }

  /** Download one file by id and adopt it locally. */
  private async applyRemote(id: string, local: Map<string, number>, versions: Map<string, number>): Promise<void> {
    try {
      await withBackupBuffer(() => this.restoreRemoteFile(id, local, versions));
    } catch (err) {
      this.applyFailures++;
      console.error(`fileSync: failed to decrypt/apply file ${id}`, err);
    }
  }

  private async restoreRemoteFile(
    id: string,
    local: Map<string, number>,
    versions: Map<string, number>,
  ): Promise<void> {
    const remote = await api.getFile(id);
    if (!remote) {
      // A local copy re-uploads over the lost contents.
      const path = await this.localPathFor(id, local);
      if (path) {
        this.dirty.add(path);
        return;
      }
      throw new Error(`File ${id} is listed in the backup but its contents are missing.`);
    }
    const { header, bytes } = await decryptFile<FileHeader>(this.dek, remote.data, this.accountId, id);
    const { path } = header;
    if (!isSafePath(path) || id !== (await fileIdFor(path))) {
      throw new Error(`Refusing to restore a backup file with an unsafe or mismatched path: ${path}`);
    }
    if (isExcluded(path)) return;

    const entry = this.state.entries[path];
    const expected: LocalVersion = {
      version: this.versionForPath(path, versions),
      mtime: local.get(path),
      digest: entry?.digest,
    };
    // An existing local collection index always merges — adopting the
    // remote copy wholesale would drop entries this device added.
    if (isCollectionIndex(path) || (isAgentFileIndex(path) && !entry)) {
      const localBytes = await readBytes(path);
      const merged = localBytes && mergeIndexes(path, localBytes, bytes);
      if (localBytes && merged?.changed) {
        // Local has extra/newer entries: adopt merged and push it back.
        await this.writeLocal(path, merged.bytes, id, remote.etag, {
          ...expected,
          digest: await fileDigest(localBytes),
        });
        // The merged bytes are not in the backup yet. Persist that, so a
        // reload before the upload still sees the file as changed.
        const written = this.state.entries[path];
        if (written?.etag === remote.etag) written.mtime = -1;
        this.dirty.add(path);
        return;
      }
    }

    // A local file at this path that we never synced (fresh device with
    // an existing workspace) may be newer than the server copy — LWW.
    if (!entry) {
      const metadata = await readFileMetadata(path);
      const mtime = metadata?.lastModified;
      if (mtime !== undefined && mtime > header.mtime) {
        this.dirty.add(path);
        return;
      }
      const existing = metadata && (await readBytes(path));
      // An interrupted upload may have lost its checkpoint. The bytes establish
      // identity even when two different writes share a size and timestamp.
      if (mtime !== undefined && existing && sameBytes(existing, bytes)) {
        this.state.entries[path] = { id, etag: remote.etag, mtime, digest: await fileDigest(bytes) };
        if (this.versionForPath(path) === this.versionForPath(path, versions)) {
          this.dirty.delete(path);
        } else {
          this.dirty.add(path);
        }
        return;
      }
      if (existing) {
        expected.digest = await fileDigest(existing);
        await this.keepConflictedCopy(path, existing, bytes);
      }
    }
    await this.writeLocal(path, bytes, id, remote.etag, expected);
  }

  private localIds = new WeakMap<Map<string, number>, Promise<Map<string, string>>>();
  private async localPathFor(id: string, local: Map<string, number>): Promise<string | undefined> {
    for (const [path, entry] of Object.entries(this.state.entries)) {
      if (entry.id === id) return local.has(path) ? path : undefined;
    }
    let ids = this.localIds.get(local);
    if (!ids) {
      ids = Promise.all([...local.keys()].map(async (path) => [await fileIdFor(path), path] as const)).then(
        (pairs) => new Map(pairs),
      );
      this.localIds.set(local, ids);
    }
    return (await ids).get(id);
  }

  private async matchesLocalDigest(path: string, digest: string): Promise<boolean> {
    return retryStaleRead(async () => {
      const file = await readBlob(path);
      return !!file && (await fileDigest(file)) === digest;
    });
  }

  private async replaceLocal(path: string, expected: LocalVersion, blob?: Blob) {
    const replace = () =>
      replaceFileIfUnchanged(path, expected.mtime, {
        blob,
        notify: (emit) => {
          this.applying.add(path);
          try {
            emit();
          } finally {
            this.applying.delete(path);
          }
        },
        unchanged: () =>
          this.versionForPath(path) === expected.version &&
          (!expected.digest || this.matchesLocalDigest(path, expected.digest)),
      });
    const replaced = await (isAgentFileIndex(path) ? withPersistenceLock("collection:agents", replace) : replace());
    if (replaced) this.restoredPaths.add(path);
    return replaced;
  }

  private async writeLocal(
    path: string,
    bytes: Uint8Array,
    id: string,
    etag: string,
    expected: LocalVersion,
  ): Promise<void> {
    if (!isSafePath(path) || id !== (await fileIdFor(path))) {
      throw new Error(`Refusing to restore a backup file with an unsafe or mismatched path: ${path}`);
    }
    if (isExcluded(path)) return;

    const written = await this.replaceLocal(path, expected, new Blob([new Uint8Array(bytes)]));
    if (!written) {
      this.dirty.add(path);
      return;
    }

    const changed = this.versionForPath(path) !== expected.version;
    this.state.entries[path] = {
      id,
      etag,
      mtime: changed ? -1 : (written.mtime ?? -1),
      digest: await fileDigest(bytes),
    };
    if (changed) this.dirty.add(path);
    else this.dirty.delete(path);
  }

  private async saveState(): Promise<void> {
    await writeJson(FILE_SYNC_STATE_PATH, this.state);
  }
}
