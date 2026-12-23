import { Batcher } from "@tanstack/pacer";
import { notify } from "./notify";

/** Serialize a storage operation across tabs, with an in-process fallback. */
const locks = new Map<string, Promise<unknown>>();

export function withPersistenceLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) {
    return navigator.locks.request(`wingman:${key}`, operation);
  }
  const previous = locks.get(key) ?? Promise.resolve();
  const result = previous.catch(() => {}).then(operation);
  locks.set(key, result);
  void result
    .finally(() => {
      if (locks.get(key) === result) locks.delete(key);
    })
    .catch(() => {});
  return result;
}

export class PendingSaveError extends AggregateError {
  constructor(errors: Iterable<unknown>) {
    super(errors, "Some changes could not be saved");
  }
}

/**
 * Coalesce pending snapshots by ID and finish each write before starting another.
 * Deletion replaces a pending save and waits for an already-running save.
 * Failed operations stay pending for an explicit flush or the next edit.
 */
export class PersistenceQueue {
  private pending = new Map<string, () => Promise<void>>();
  private active: Promise<void> | undefined;
  /** Runs one flush a fixed delay after the first edit; later edits join that flush rather than postponing it. */
  private readonly batch: Batcher<string>;
  private readonly onError: (error: unknown) => void;
  private stopped = false;
  private saveFailed = false;

  constructor(onError: (error: unknown) => void, delayMs = 100) {
    this.onError = onError;
    this.batch = new Batcher<string>(() => void this.flush().catch(this.onError), { wait: delayMs });
  }

  schedule(id: string, operation: () => Promise<void>): void {
    if (this.stopped) throw new Error("Storage was reset. Reload before saving changes.");
    this.pending.set(id, operation);
    // Bound the wait from the first edit, even during continuous streaming.
    if (!this.batch.store.state.isPending) this.batch.addItem(id);
  }

  hasPending(id: string): boolean {
    return this.pending.has(id);
  }

  get hasFailedSaves(): boolean {
    return this.saveFailed && !this.stopped;
  }

  private unschedule(): void {
    this.batch.cancel();
    this.batch.clear();
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.pending.clear();
    this.unschedule();
    updateSaveNotice();
    return this.active?.catch(() => {}) ?? Promise.resolve();
  }

  /** A failure saving another record must not report this creation as failed. */
  flushRecord(id: string): Promise<void> {
    return this.flush().catch((error) => {
      if (this.pending.has(id)) throw error;
    });
  }

  flush(): Promise<void> {
    this.unschedule();
    if (this.active) return this.active;

    this.active = Promise.resolve()
      .then(async () => {
        const attempted = new Set<() => Promise<void>>();
        const errors = new Map<string, unknown>();
        while (true) {
          const next = [...this.pending].find(([, operation]) => !attempted.has(operation));
          if (!next) break;
          const [id, operation] = next;
          attempted.add(operation);
          try {
            await operation();
            if (this.pending.get(id) === operation) this.pending.delete(id);
            errors.delete(id);
          } catch (error) {
            errors.set(id, error);
          }
        }
        this.saveFailed = errors.size > 0;
        if (this.saveFailed) throw new PendingSaveError(errors.values());
      })
      .finally(() => {
        this.active = undefined;
        updateSaveNotice();
      });
    return this.active;
  }
}

const queues = new Map<symbol, PersistenceQueue>();
let saveNoticeVisible = false;

function retrySaves(): void {
  notify.retryingSaves();
  void flushPersistence().catch((error) => {
    console.error("Retry saving failed:", error);
    if (saveNoticeVisible) notify.pendingSaves(retrySaves);
  });
}

function updateSaveNotice(): void {
  if (typeof window === "undefined") return;
  const hasFailedSaves = [...queues.values()].some((queue) => queue.hasFailedSaves);
  if (hasFailedSaves === saveNoticeVisible) return;
  saveNoticeVisible = hasFailedSaves;
  if (hasFailedSaves) notify.pendingSaves(retrySaves);
  else notify.dismissSaveNotice();
}

export function registerPersistenceQueue(queue: PersistenceQueue): () => void {
  const token = Symbol();
  queues.set(token, queue);
  updateSaveNotice();
  return () => {
    queues.delete(token);
    updateSaveNotice();
  };
}

/** Backups must include edits that have not reached their debounce deadline. */
export async function flushPersistence(): Promise<void> {
  const results = await Promise.allSettled([...new Set(queues.values())].map((queue) => queue.flush()));
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length) throw new AggregateError(errors, "Could not finish saving changes");
}

/**
 * Backups are the recovery path when saving itself is broken (for example a
 * corrupt index that makes every queued save fail). Let the export snapshot
 * saved files and report the incomplete result if it can create the archive.
 */
export async function flushForBackup(): Promise<boolean> {
  try {
    await flushPersistence();
    return true;
  } catch (error) {
    console.warn("Some unsaved changes could not be included in this backup:", error);
    return false;
  }
}

/** A confirmed full reset must not be undone by late debounce callbacks. */
export async function stopPersistence(): Promise<void> {
  await Promise.all([...new Set(queues.values())].map((queue) => queue.stop()));
}
