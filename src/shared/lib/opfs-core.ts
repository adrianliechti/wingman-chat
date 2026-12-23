import { contentToBlob } from "./fileContent";
import { forgetBackup } from "./rememberedBackup";
import { invalidateBackupSessions, WORKSPACE_OWNER_KEY } from "./backupLifecycle";
import { inferContentTypeFromPath } from "./fileTypes";
import { stopPersistence, withPersistenceLock } from "./persistence";
import { decodeDataURL, readAsDataURL } from "./utils";
import { isRebuildableCollection, salvageIndexEntries, scanFolderIndex } from "./opfs-index";
import { isStorageUnavailable } from "./storageErrors";

/**
 * OPFS Core — File/folder CRUD, index management, storage usage, and shared utilities.
 *
 * Directory structure:
 *
 *   /skills/{name}/
 *   ├── SKILL.md              # Required - YAML frontmatter + markdown body
 *   ├── scripts/              # Optional executables
 *   ├── references/           # Optional documentation
 *   └── assets/               # Optional templates, data files
 *   /skills/index.json        # Skills index for fast listing
 *
 *   /chats/{id}/
 *   ├── chat.json             # Metadata + native transcript (media as blob refs); pre-v2 records migrate on load
 *   ├── blobs/{uuid}.bin      # Co-located message blobs (images, audio)
 *   └── artifacts/{path}      # Artifact files stored as real files
 *   /chats/index.json         # Chats index for fast listing
 *
 *   /repositories/{id}/
 *   ├── repository.json       # Metadata (name, embedder, instructions)
 *   ├── index.json            # File listing with status
 *   └── files/{fileId}/
 *       ├── metadata.json     # File metadata
 *       ├── content.txt       # Extracted text content
 *       └── embeddings.bin    # Embedding vectors as Float32Array
 *   /repositories/index.json  # Repositories index for fast listing
 *
 *   /images/{id}/
 *   ├── metadata.json         # Metadata
 *   └── image.bin             # Image binary
 *   /images/index.json        # Images index for fast listing
 *
 *   /projects/{id}/
 *   ├── project.json          # Name, description, instructions and the shared file listing
 *   └── files/{fileId}        # Shared file bytes, named by id
 *   /projects/index.json      # Projects index for fast listing
 *
 *   /drafts/{key}/            # Unsent composer state; key is chat-{chatId} or new-{projectId|chat}
 *   ├── draft.json            # Text, skills, attachments and pending file listing
 *   └── files/{id}            # Pending attachment bytes
 *
 *   /profile.json             # User profile settings
 */

// ============================================================================
// Mutation notifications
// ============================================================================

type OpfsMutationKind = "write" | "delete" | "delete-dir";
export type OpfsMutationListener = (path: string, kind: OpfsMutationKind) => void;

const mutationListeners = new Set<OpfsMutationListener>();

/** Watch every OPFS mutation that goes through this module. Paths are
 *  normalized (no leading/duplicate slashes); "delete-dir" paths name a
 *  directory whose entire subtree was removed. */
export function onOpfsMutation(fn: OpfsMutationListener): () => void {
  mutationListeners.add(fn);
  return () => mutationListeners.delete(fn);
}

function normalizeOpfsPath(path: string): string {
  return path.split("/").filter(Boolean).join("/");
}

function notifyMutation(path: string, kind: OpfsMutationKind): void {
  const normalized = normalizeOpfsPath(path);
  for (const fn of mutationListeners) fn(normalized, kind);
}

// ============================================================================
// Core OPFS Operations
// ============================================================================

let rootHandle: Promise<FileSystemDirectoryHandle> | null = null;
let storageReset = false;
const activeWrites = new Set<Promise<unknown>>();

const WRITE_ATTEMPTS = 3;
const WRITE_RETRY_DELAY_MS = 1000;

// File mutations share the tree lock; recursive deletion takes it exclusively.
function withTreeMutation<T>(operation: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) return navigator.locks.request("wingman:opfs-tree", { mode: "shared" }, operation);
  return withPersistenceLock("opfs-tree", operation);
}

/**
 * Get the OPFS root directory handle.
 * Caches the handle for subsequent calls.
 */
export function getRoot(): Promise<FileSystemDirectoryHandle> {
  rootHandle ??= openRoot().catch((error) => {
    // The next call tries again; Chromium opens a working store once its database is readable.
    rootHandle = null;
    throw error;
  });
  return rootHandle;
}

// Honor the bucket selected by earlier versions.
const STORAGE_BUCKET_KEY = "wingman:storage-bucket";
const RECOVERY_BUCKET = "wingman-recovery";

function storedBucket(): string | null {
  return typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_BUCKET_KEY);
}

async function openRoot(): Promise<FileSystemDirectoryHandle> {
  const bucket = storedBucket();
  if (bucket && navigator.storageBuckets) return (await navigator.storageBuckets.open(bucket)).getDirectory();
  return navigator.storage.getDirectory();
}

/**
 * Get a directory handle at the given path.
 * Creates parent directories only when create=true.
 */
export async function getDirectory(
  path: string,
  options: { create?: boolean } = {},
): Promise<FileSystemDirectoryHandle> {
  const { create = false } = options;
  const root = await getRoot();
  const parts = path.split("/").filter(Boolean);

  let current = root;
  for (const part of parts) {
    current = await current.getDirectoryHandle(part, { create });
  }

  return current;
}

/**
 * Write JSON data to a file.
 */
export async function writeJson<T>(path: string, data: T): Promise<void> {
  await writeBlob(path, jsonBlob(path, data));
}

function jsonBlob(path: string, data: unknown): Blob {
  const json = JSON.stringify(data);
  if (json === undefined) throw new TypeError(`Cannot write undefined JSON to ${path}`);
  return contentToBlob(json, "application/json");
}

/**
 * Write text data to a file.
 */
export async function writeText(
  path: string,
  content: string,
  contentType: string = "text/plain;charset=utf-8",
): Promise<void> {
  await writeBlob(path, contentToBlob(content, contentType));
}

/**
 * Write binary data to a file.
 * Uses FileSystemWritableFileStream for Safari compatibility.
 */
export function writeBlob(path: string, blob: Blob): Promise<void> {
  return writeFileBlob(path, blob, false);
}

async function writeFileBlob(path: string, blob: Blob, append: boolean): Promise<void> {
  if (storageReset) throw new Error("Storage was reset. Reload before saving changes.");
  const { dir, name } = parsePath(path);
  const result = withTreeMutation(() =>
    withPersistenceLock(`file:${dir}/${name}`, () => writeAndNotify(dir, name, blob, append)),
  );
  activeWrites.add(result);
  try {
    await result;
  } finally {
    activeWrites.delete(result);
  }
}

async function writeAndNotify(dir: string, name: string, blob: Blob, append: boolean): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await writeFileBlobUnlocked(dir, name, blob, append);
      break;
    } catch (error) {
      if (!isStorageUnavailable(error) || attempt === WRITE_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY_DELAY_MS * attempt));
    }
  }
  notifyMutation(`${dir}/${name}`, "write");
}

async function writeFileBlobUnlocked(
  dir: string,
  name: string,
  blob: Blob,
  append: boolean,
): Promise<FileSystemFileHandle> {
  if (storageReset) throw new Error("Storage was reset. Reload before saving changes.");
  const directory = await getDirectory(dir, { create: true });
  let fileHandle: FileSystemFileHandle;
  let created = false;
  try {
    fileHandle = await directory.getFileHandle(name);
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== "NotFoundError") throw error;
    fileHandle = await directory.getFileHandle(name, { create: true });
    created = true;
  }
  let writable: FileSystemWritableFileStream | undefined;
  try {
    writable = await fileHandle.createWritable(append ? { keepExistingData: true } : undefined);
    if (append) await writable.seek((await fileHandle.getFile()).size);
    await writable.write(blob);
    await writable.close();
  } catch (error) {
    // Closing after a failed write can commit truncated data over the last
    // good file. Abort the staging stream and preserve the original error.
    await writable?.abort().catch(() => {});
    // create:true makes an empty file before the write starts. Leaving it
    // behind poisons JSON loads and can masquerade as a stored hash blob.
    if (created) await directory.removeEntry(name).catch(() => {});
    throw error;
  }
  return fileHandle;
}

/** Apply a remote file and return the committed timestamp under the same file lock. */
export async function replaceFileIfUnchanged(
  path: string,
  expectedMtime: number | undefined,
  options: { blob?: Blob; notify?: (emit: () => void) => void; unchanged?: () => boolean | Promise<boolean> },
): Promise<{ mtime?: number } | undefined> {
  if (storageReset) throw new Error("Storage was reset. Reload before saving changes.");
  const { dir, name } = parsePath(path);
  const result = withTreeMutation(() =>
    withPersistenceLock(`file:${dir}/${name}`, async () => {
      if (storageReset) throw new Error("Storage was reset. Reload before saving changes.");
      const current = await readFileMetadata(path);
      if (current?.lastModified !== expectedMtime || (options.unchanged && !(await options.unchanged())))
        return undefined;
      if (options.blob) {
        const handle = await writeFileBlobUnlocked(dir, name, options.blob, false);
        (options.notify ?? ((emit) => emit()))(() => notifyMutation(path, "write"));
        return { mtime: (await handle.getFile()).lastModified };
      } else if (current) {
        const directory = await getDirectory(dir);
        await directory.removeEntry(name);
        (options.notify ?? ((emit) => emit()))(() => notifyMutation(path, "delete"));
      }
      return {};
    }),
  );
  activeWrites.add(result);
  try {
    return await result;
  } finally {
    activeWrites.delete(result);
  }
}

/**
 * Append binary data to a file (creates the file if missing).
 *
 * Uses `createWritable({ keepExistingData: true })` and seeks to the
 * file's current size — supported by every modern browser. This keeps
 * append-only logs (e.g. JSONL chat logs) from being rewritten in full
 * on every save.
 */
export function appendBlob(path: string, blob: Blob): Promise<void> {
  return writeFileBlob(path, blob, true);
}

/**
 * Read JSON data from a file.
 * Returns undefined if file doesn't exist.
 */
export async function readJson<T>(path: string): Promise<T | undefined> {
  const text = await readText(path);
  // A write creates the file empty before its bytes commit.
  if (text === undefined || text === "") {
    return undefined;
  }
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}`, { cause: error });
  }
}

/**
 * Read text content from a file.
 * Returns undefined if file doesn't exist.
 */
export function readText(path: string): Promise<string | undefined> {
  return retryStaleRead(async () => {
    const blob = await readBlob(path);
    if (!blob) {
      return undefined;
    }
    return blob.text();
  });
}

export function readBytes(path: string): Promise<Uint8Array | undefined> {
  return retryStaleRead(async () => {
    const blob = await readBlob(path);
    return blob && new Uint8Array(await blob.arrayBuffer());
  });
}

/** Chromium reports a changed snapshot as NotReadableError or, on some platforms, InvalidStateError. */
export function isChangedSnapshotError(error: unknown): boolean {
  return error instanceof DOMException && (error.name === "NotReadableError" || error.name === "InvalidStateError");
}

/** Re-run a read whose OPFS File snapshot was invalidated by a concurrent write. */
export async function retryStaleRead<T>(read: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      // Chromium reports NotFoundError when the snapshot's file is replaced mid-read.
      const stale = isChangedSnapshotError(error) || (error instanceof DOMException && error.name === "NotFoundError");
      if (attempt >= attempts || !stale) throw error;
    }
  }
}

/**
 * Read binary data from a file.
 * Returns undefined if file doesn't exist.
 */
export async function readBlob(path: string): Promise<File | undefined> {
  try {
    const { dir, name } = parsePath(path);
    const directory = await getDirectory(dir);
    const fileHandle = await directory.getFileHandle(name);
    const file = await fileHandle.getFile();
    return file;
  } catch (error) {
    // NotFoundError is expected for missing files
    if (error instanceof DOMException && error.name === "NotFoundError") {
      return undefined;
    }
    throw error;
  }
}

/**
 * Read file metadata without hydrating file content.
 * Returns undefined if file doesn't exist.
 */
export async function readFileMetadata(
  path: string,
): Promise<{ size: number; contentType?: string; lastModified?: number } | undefined> {
  try {
    const { dir, name } = parsePath(path);
    const directory = await getDirectory(dir);
    const fileHandle = await directory.getFileHandle(name);
    const file = await fileHandle.getFile();

    return {
      size: file.size,
      contentType: inferContentType(path) || file.type,
      lastModified: file.lastModified,
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") {
      return undefined;
    }
    throw error;
  }
}

/**
 * Delete a file.
 * Silently succeeds if file doesn't exist.
 */
export async function deleteFile(path: string): Promise<void> {
  const { dir, name } = parsePath(path);
  await withTreeMutation(() => withPersistenceLock(`file:${dir}/${name}`, () => deleteFileUnlocked(dir, name)));
}

async function deleteFileUnlocked(dir: string, name: string): Promise<void> {
  try {
    const directory = await getDirectory(dir);
    await directory.removeEntry(name);
    notifyMutation(`${dir}/${name}`, "delete");
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  }
}

/**
 * Check if a file exists.
 */
export async function fileExists(path: string): Promise<boolean> {
  try {
    const { dir, name } = parsePath(path);
    const directory = await getDirectory(dir);
    await directory.getFileHandle(name);
    return true;
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") {
      return false;
    }
    throw error;
  }
}

/**
 * List all files in a directory.
 * Returns file names (not full paths).
 */
export async function listFiles(dirPath: string): Promise<string[]> {
  try {
    const directory = await getDirectory(dirPath);
    const files: string[] = [];

    for await (const [name, handle] of directory.entries()) {
      if (handle.kind === "file") {
        files.push(name);
      }
    }

    return files;
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") {
      return [];
    }
    throw error;
  }
}

/**
 * List all directories in a directory.
 * Returns directory names (not full paths).
 */
export async function listDirectories(dirPath: string): Promise<string[]> {
  try {
    const directory = await getDirectory(dirPath);
    const dirs: string[] = [];

    for await (const [name, handle] of directory.entries()) {
      if (handle.kind === "directory") {
        dirs.push(name);
      }
    }

    return dirs;
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") {
      return [];
    }
    throw error;
  }
}

/**
 * Delete a directory and all its contents recursively.
 */
export async function deleteDirectory(path: string): Promise<void> {
  await deleteDirectoryIf(path, () => true);
}

type DirectoryDeletionFiles = { writeJson: typeof writeJson; deleteFile: typeof deleteFile };

/** Check a deletion precondition under the tree lock. Use the supplied writes to journal the deletion. */
export async function deleteDirectoryIf(
  path: string,
  canDelete: (files: DirectoryDeletionFiles) => boolean | Promise<boolean>,
): Promise<boolean> {
  return withPersistenceLock("opfs-tree", async () => {
    const parts = path.split("/").filter(Boolean);
    if (parts.length === 0) return false;
    const files: DirectoryDeletionFiles = {
      writeJson: async (filePath, data) => {
        const { dir, name } = parsePath(filePath);
        await writeAndNotify(dir, name, jsonBlob(filePath, data), false);
      },
      deleteFile: (filePath) => {
        const { dir, name } = parsePath(filePath);
        return deleteFileUnlocked(dir, name);
      },
    };
    if (!(await canDelete(files))) return false;
    try {
      const parentPath = parts.slice(0, -1).join("/");
      const dirName = parts[parts.length - 1];

      const parent = parentPath ? await getDirectory(parentPath) : await getRoot();
      await parent.removeEntry(dirName, { recursive: true });
      notifyMutation(path, "delete-dir");
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
    return true;
  });
}

/** Another tab is wiping storage; later writes from this tab would survive the wipe. */
export function fenceStorage(): void {
  storageReset = true;
}

async function clearRoot(root: FileSystemDirectoryHandle): Promise<void> {
  for await (const [name] of root.entries()) {
    await root.removeEntry(name, { recursive: true });
    notifyMutation(name, "delete-dir");
  }
}

async function clearRecoveryStorage(): Promise<void> {
  const bucket = storedBucket();
  const buckets = navigator.storageBuckets;
  if (!buckets) {
    if (bucket) throw new Error("This browser cannot open recovery storage.");
    return;
  }
  const name = bucket ?? (await buckets.keys()).find((name) => name === RECOVERY_BUCKET);
  if (name) await clearRoot(await (await buckets.open(name)).getDirectory());
}

/**
 * Clear all OPFS storage.
 */
export async function clearAll(): Promise<void> {
  storageReset = true;
  // Fence every sync engine (here and in peer tabs) before the tree disappears;
  // otherwise they would replay the local deletions against the online backup.
  invalidateBackupSessions(true);
  await forgetBackup().catch((error) => console.warn("Couldn't forget this browser's backup access:", error));
  await stopPersistence();
  await Promise.allSettled(activeWrites);
  await withPersistenceLock("opfs-tree", async () => {
    const stores = ["the original browser storage", "the browser’s recovery storage"];
    const results = await Promise.allSettled([
      navigator.storage.getDirectory().then(clearRoot),
      clearRecoveryStorage(),
    ]);
    const failures = results.flatMap((result, index) =>
      result.status === "rejected" ? [{ store: stores[index], error: result.reason }] : [],
    );
    if (failures.length) {
      throw new AggregateError(
        failures.map(({ error }) => error),
        `Some data may remain in ${failures.map(({ store }) => store).join(" and ")}.`,
      );
    }
  });
  if (typeof localStorage !== "undefined") localStorage.removeItem(WORKSPACE_OWNER_KEY);
}

// ============================================================================
// Index Management
// ============================================================================

export interface IndexEntry {
  id: string;
  projectId?: string;
  title?: string;
  customTitle?: string;
  customIndex?: number;
  created?: string; // ISO date string (absent on entries written before this field existed)
  updated: string; // ISO date string
}

/**
 * Read the index for a collection.
 */
export async function readIndex(collection: string): Promise<IndexEntry[]> {
  let index: unknown;
  try {
    index = await readJson<unknown>(`${collection}/index.json`);
  } catch (error) {
    if (!(error instanceof Error && error.cause instanceof SyntaxError)) throw error;
    return healIndex(collection, error);
  }
  if (index === undefined) return [];
  if (!Array.isArray(index) || index.some((entry) => !entry || typeof entry.id !== "string" || !entry.id)) {
    return healIndex(collection, new Error(`Invalid index in ${collection}/index.json`));
  }
  return index as IndexEntry[];
}

/**
 * A damaged listing would otherwise hide every record and fail every save
 * until the user finds "Rebuild indexes". The folders are the source of
 * truth, so rebuild the listing from them and store it. Callers hold the
 * collection lock, which serializes this with every other index writer.
 */
async function healIndex(collection: string, reason: Error): Promise<IndexEntry[]> {
  console.warn(`Repairing ${collection}/index.json from stored records:`, reason);
  const salvaged = await salvageIndexEntries(collection);
  const entries = isRebuildableCollection(collection) ? await scanFolderIndex(collection, salvaged) : salvaged;
  await writeJson(`${collection}/index.json`, entries);
  return entries;
}

/**
 * Write the index for a collection.
 */
/** Lock the complete read/modify/write, including updates from other tabs. */
async function updateIndex(collection: string, update: (entries: IndexEntry[]) => IndexEntry[]): Promise<void> {
  await withPersistenceLock(`index:${collection}`, async () => {
    await writeJson(`${collection}/index.json`, update(await readIndex(collection)));
  });
}

/**
 * Add or update an entry in the collection index.
 */
export async function upsertIndexEntry(collection: string, entry: IndexEntry): Promise<void> {
  await updateIndex(collection, (index) => [...index.filter((item) => item.id !== entry.id), entry]);
}

/**
 * Remove an entry from the collection index.
 */
export async function removeIndexEntry(collection: string, id: string): Promise<void> {
  await updateIndex(collection, (index) => index.filter((entry) => entry.id !== id));
}

// ============================================================================
// Storage Usage
// ============================================================================

interface StorageEntry {
  path: string;
  size: number;
}

export interface StorageUsage {
  totalSize: number;
  entries: StorageEntry[];
}

/**
 * Calculate storage usage for all OPFS data.
 */
export async function getStorageUsage(): Promise<StorageUsage> {
  const entries: StorageEntry[] = [];
  let totalSize = 0;

  async function scanDirectory(dirPath: string, handle: FileSystemDirectoryHandle): Promise<void> {
    for await (const [name, entryHandle] of handle.entries()) {
      const entryPath = dirPath ? `${dirPath}/${name}` : name;

      if (entryHandle.kind === "file") {
        const fileHandle = entryHandle as FileSystemFileHandle;
        const file = await fileHandle.getFile();
        entries.push({ path: entryPath, size: file.size });
        totalSize += file.size;
      } else {
        await scanDirectory(entryPath, entryHandle as FileSystemDirectoryHandle);
      }
    }
  }

  const root = await getRoot();
  await scanDirectory("", root);

  return { totalSize, entries };
}

// ============================================================================
// Data URL / Blob Conversion Utilities
// ============================================================================

/**
 * Convert a data URL to a Blob.
 */
export function dataUrlToBlob(dataUrl: string): Blob {
  return decodeDataURL(dataUrl);
}

/**
 * Convert a Blob to a data URL. Pass `contentType` to stamp the MIME explicitly:
 * OPFS stores raw bytes, so a blob read back from storage carries a type the
 * browser guessed from the filename (empty, application/octet-stream, or
 * application/macbinary on Safari) — never the original. Embedding that guess in
 * the data URL makes the backend reject the attachment, so callers that know the
 * real type should pass it.
 */
export function blobToDataUrl(blob: Blob, contentType?: string): Promise<string> {
  return readAsDataURL(contentType && contentType !== blob.type ? new Blob([blob], { type: contentType }) : blob);
}

/**
 * Check if a string is a data URL.
 */
export function isDataUrl(str: string): boolean {
  return str.startsWith("data:");
}

/**
 * Create a blob reference string.
 */
export function createBlobRef(id: string): string {
  return `blob:${id}`;
}

/**
 * Extract blob ID from a blob reference.
 */
export function parseBlobRef(ref: string): string | null {
  if (!ref.startsWith("blob:")) {
    return null;
  }
  return ref.slice(5);
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Parse a path into directory and filename.
 */
export function parsePath(path: string): { dir: string; name: string } {
  const parts = path.split("/").filter(Boolean);
  if (parts.length === 0) {
    throw new Error("Invalid path: empty");
  }

  const name = parts.pop();
  if (!name) {
    throw new Error(`Invalid path: ${path}`);
  }
  const dir = parts.join("/");

  return { dir, name };
}

/**
 * Infer content type from file path extension.
 */
export function inferContentType(path: string): string | undefined {
  return inferContentTypeFromPath(path);
}
