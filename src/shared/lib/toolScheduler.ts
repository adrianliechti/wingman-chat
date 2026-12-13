/**
 * Orders the tool calls of one run. TanStack starts a turn's server tools
 * together, in call order. Parallel calls overlap with their parallel
 * neighbours; any other call waits for every earlier call and holds back the
 * calls after it. A failed or cancelled call releases the calls behind it.
 */
export function createToolScheduler() {
  const settled = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      () => undefined,
    );
  let barrier: Promise<unknown> = Promise.resolve();
  let overlapping: Promise<unknown>[] = [];

  return function schedule<T>(parallel: boolean, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const turn = parallel ? barrier : Promise.all([barrier, ...overlapping]);
    const result = whenReady(turn, signal).then(run);
    if (parallel) {
      overlapping.push(settled(result));
    } else {
      barrier = settled(result);
      overlapping = [];
    }
    return result;
  };
}

function whenReady(turn: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (!signal) return turn.then(() => undefined);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void turn.then(() => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    });
  });
}
