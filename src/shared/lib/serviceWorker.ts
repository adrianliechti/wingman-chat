import { withAbort } from "./abortSignals";

// navigator.serviceWorker.ready only covers the page’s own scope. Preview and
// notification workers use dedicated scopes so they never control the app.
export async function waitForActivation(reg: ServiceWorkerRegistration, signal: AbortSignal): Promise<void> {
  const worker = reg.active || reg.installing || reg.waiting;
  if (!worker) throw new Error("Service worker unavailable.");
  if (worker.state === "activated") return;
  let onChange!: () => void;
  try {
    await withAbort(
      signal,
      () =>
        new Promise<void>((resolve, reject) => {
          onChange = () => {
            if (worker.state === "activated") resolve();
            else if (worker.state === "redundant") reject(new Error("Service worker activation failed."));
          };
          worker.addEventListener("statechange", onChange);
          onChange();
        }),
    );
  } finally {
    if (onChange) worker.removeEventListener("statechange", onChange);
  }
}
