import { withPersistenceLock } from "./persistence";

const MEMORY_RETRY_MS = 30_000;
let retryAt = 0;

export class BackupMemoryError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("Backup is waiting to retry after a memory allocation failed.");
    this.retryAfterMs = retryAfterMs;
  }
}

/** File and chat-attachment encryption both buffer entire objects. Only one
 * such backup may run at a time. An allocation failure leaves it pending. */
export function withBackupBuffer<T>(operation: () => Promise<T>): Promise<T> {
  return withPersistenceLock("backup-buffer", async () => {
    const remaining = retryAt - Date.now();
    if (remaining > 0) throw new BackupMemoryError(remaining);
    retryAt = 0;
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      retryAt = Date.now() + MEMORY_RETRY_MS;
      throw new BackupMemoryError(MEMORY_RETRY_MS);
    }
  });
}
