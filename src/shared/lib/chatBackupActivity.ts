import { flushPersistence } from "./persistence";

// Nesting covers a send, its connection, and any queued/tool continuations.
const attachments = Symbol("attachments");
const active = new Map<string | symbol, Set<() => void>>();
const listeners = new Set<() => void>();

export function isChatBackupPaused(id: string): boolean {
  return active.has(id) || active.has(attachments);
}

export function areFileBackupsPaused(): boolean {
  return active.size > 0;
}

export function onChatBackupReady(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function beginChatBackupPause(id: string): () => void {
  return beginBackupPause(id);
}

/** Give foreground attachment decoding and local writes priority over backup. */
export function beginAttachmentBackupPause(): () => void {
  return beginBackupPause(attachments);
}

function beginBackupPause(id: string | symbol): () => void {
  const holds = active.get(id) ?? new Set<() => void>();
  const release = () => {
    const current = active.get(id);
    if (!current?.delete(release)) return;
    if (current.size === 0) {
      active.delete(id);
      for (const listener of listeners) listener();
    }
  };
  holds.add(release);
  active.set(id, holds);
  return release;
}

/** Stop freezes native persistence even if a provider ignores its abort signal. */
export async function finishStoppedChatBackups(id: string): Promise<void> {
  const releases = [...(active.get(id) ?? [])];
  await finishChatBackupPause(() => {
    for (const release of releases) release();
  });
}

/** Preserve frequent local saves; publish the final durable state after completion/stop/error. */
export async function finishChatBackupPause(release: () => void): Promise<void> {
  // Without a running backup there is nothing to publish; queued saves finish on their own schedule.
  if (listeners.size === 0) {
    release();
    return;
  }
  try {
    await flushPersistence();
  } catch (error) {
    console.error("Couldn't finish saving the chat before backup", error);
  } finally {
    release();
  }
}

export class BackupPausedError extends Error {}

export function requireChatBackupReady(id: string): void {
  if (isChatBackupPaused(id)) throw new BackupPausedError("Chat backup waits for foreground work to finish.");
}

export function requireFileBackupReady(): void {
  if (areFileBackupsPaused()) throw new BackupPausedError("File backup waits for foreground work to finish.");
}
