import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { withPersistenceLock } from "@/shared/lib/persistence";
import { usePersistenceQueue } from "./usePersistenceQueue";
import * as opfs from "@/shared/lib/opfs";
import { notify } from "@/shared/lib/notify";
import { subscribeStorageChanges } from "@/shared/lib/storageChanges";

/**
 * Options for usePersistedState hook
 */
export interface UsePersistedStateOptions<T> {
  /** File path in OPFS (e.g., 'profile.json') */
  key: string;

  /** Default value when no persisted data exists */
  defaultValue: T;

  /** Debounce delay in ms before saving (default: 0 = immediate) */
  debounceMs?: number;

  /** Optional validation/transformation on load */
  onLoad?: (data: T) => T;

  /** Optional transformation before save (return undefined to delete) */
  onSave?: (data: T) => T | undefined;
}

export interface UsePersistedStateReturn<T> {
  /** Current state value */
  value: T;

  /** Update the state */
  setValue: React.Dispatch<React.SetStateAction<T>>;

  /** Whether initial load from OPFS has completed */
  isLoaded: boolean;

  /** Force an immediate save (bypasses debounce) */
  flush: () => Promise<void>;
}

/** Loading and saving share one session per key and the ordinary persistence queue. */
export function usePersistedState<T>({
  key,
  defaultValue,
  debounceMs = 0,
  onLoad,
  onSave,
}: UsePersistedStateOptions<T>): UsePersistedStateReturn<T> {
  const [, render] = useState(0);
  const callbacks = useRef({ defaultValue, onLoad, onSave });
  callbacks.current = { defaultValue, onLoad, onSave };
  const queue = usePersistenceQueue(debounceMs);
  const session = useMemo(
    () => ({
      key,
      value: callbacks.current.defaultValue,
      loaded: false,
      edits: [] as React.SetStateAction<T>[],
      loading: undefined as Promise<void> | undefined,
    }),
    [key],
  );

  const load = useCallback(() => {
    const { defaultValue: initialValue, onLoad: transform } = callbacks.current;
    session.loading ??= opfs
      .readJson<T>(session.key)
      .then((data) => {
        let value = data === undefined ? initialValue : transform ? transform(data) : data;
        // Rebase edits made during loading onto the saved value. An explicit
        // replacement remains a replacement; functional updates keep other fields.
        for (const edit of session.edits) value = typeof edit === "function" ? (edit as (value: T) => T)(value) : edit;
        session.value = value;
        session.edits = [];
        session.loaded = true;
        render((n) => n + 1);
      })
      .catch((error) => {
        session.loading = undefined;
        throw error;
      });
    return session.loading;
  }, [session]);

  useEffect(() => {
    void load().catch((error) => notify.error("Couldn't load saved settings", error));
  }, [load]);

  useEffect(() => {
    let active = true;
    let request = 0;
    const unsubscribe = subscribeStorageChanges((paths) => {
      if (!paths.includes(session.key)) return;
      const current = ++request;
      const refresh = async () => {
        await load();
        if (queue.hasPending(session.key)) return;
        const before = session.value;
        const data = await opfs.readJson<T>(session.key);
        if (!active || current !== request || queue.hasPending(session.key) || session.value !== before) return;
        const { defaultValue, onLoad } = callbacks.current;
        session.value = data === undefined ? defaultValue : onLoad ? onLoad(data) : data;
        render((n) => n + 1);
      };
      void refresh().catch((error) => notify.error("Couldn't load saved settings", error));
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [load, queue, session]);

  const setValue = useCallback<React.Dispatch<React.SetStateAction<T>>>(
    (edit) => {
      session.value = typeof edit === "function" ? (edit as (value: T) => T)(session.value) : edit;
      if (!session.loaded) session.edits.push(edit);
      const deferSnapshot = !session.loaded;
      const snapshot = session.value;
      const transform = callbacks.current.onSave;
      queue.schedule(session.key, async () => {
        await load();
        const value = deferSnapshot ? session.value : snapshot;
        const stored = transform ? transform(value) : value;
        await withPersistenceLock("collection:profile", () =>
          stored === undefined ? opfs.deleteFile(session.key) : opfs.writeJson(session.key, stored),
        );
      });
      render((n) => n + 1);
    },
    [load, queue, session],
  );

  const flush = useCallback(async () => {
    await load();
    await queue.flushRecord(session.key);
  }, [load, queue, session]);

  return { value: session.value, setValue, isLoaded: session.loaded, flush };
}
