import { listDirectories, listFiles, readBlob, readJson } from "./opfs-core";

export const FILE_SYNC_STATE_PATH = "_sync/files.json";

export interface FileEntry {
  id: string;
  etag: string;
  mtime: number;
  /** Older checkpoints have no proof of the confirmed contents. */
  digest?: string;
}

export interface FileSyncState {
  userId: string;
  entries: Record<string, FileEntry>;
}

const CHAT_WORKSPACE_FOLDERS = ["artifacts", "artifact-state", "artifact-versions"];

export function chatWorkspaceOf(path: string): string | undefined {
  const [root, chatId, folder, file] = path.split("/", 4);
  return root === "chats" && chatId && file !== undefined && CHAT_WORKSPACE_FOLDERS.includes(folder)
    ? chatId
    : undefined;
}

/** The revision listing is rebuilt from the individual immutable revisions. */
export function isArtifactRevisionIndex(path: string): boolean {
  return /^chats\/[^/]+\/artifact-versions\/[^/]+\/history\.json$/.test(path);
}

export async function fileDigest(data: Uint8Array | Blob): Promise<string> {
  if (data instanceof Uint8Array) {
    const digest = await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  const { createSHA256 } = await import("hash-wasm");
  const hash = await createSHA256();
  // Verify large local files without materializing a second full copy.
  const chunkSize = 1024 * 1024;
  for (let start = 0; start < data.size; start += chunkSize) {
    hash.update(new Uint8Array(await data.slice(start, start + chunkSize).arrayBuffer()));
  }
  return hash.digest();
}

/** Called under the OPFS tree lock before removing a chat folder. */
export async function hasUnbackedChatFiles(userId: string, chatId: string): Promise<boolean> {
  let stateRead: Promise<FileSyncState | undefined> | undefined;
  async function hasUnbackedFile(directory: string): Promise<boolean> {
    for (const name of await listFiles(directory)) {
      const path = `${directory}/${name}`;
      if (isArtifactRevisionIndex(path)) continue;
      const file = await readBlob(path);
      if (!file) continue;
      const state = await (stateRead ??= readJson<FileSyncState>(FILE_SYNC_STATE_PATH));
      const entry = state?.userId === userId ? state.entries[path] : undefined;
      if (!entry || file.lastModified !== entry.mtime) return true;
      if (entry.digest && (await fileDigest(file)) !== entry.digest) return true;
    }
    for (const name of await listDirectories(directory)) {
      if (await hasUnbackedFile(`${directory}/${name}`)) return true;
    }
    return false;
  }
  for (const folder of CHAT_WORKSPACE_FOLDERS) {
    if (await hasUnbackedFile(`chats/${chatId}/${folder}`)) return true;
  }
  return false;
}
