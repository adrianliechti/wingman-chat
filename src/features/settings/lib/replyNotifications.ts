import { withAbort } from "@/shared/lib/abortSignals";
import { waitForActivation } from "@/shared/lib/serviceWorker";

const STORAGE_KEY = "app_notifications";
const OPEN_REPLY = "wingman:open-reply";
export const LONG_REPLY_SECONDS = 30;

export function notificationPermission() {
  if (typeof Notification === "undefined" || typeof Notification.requestPermission !== "function") return "unsupported";
  return Notification.permission;
}

export function replyNotificationsEnabled(permission = notificationPermission()) {
  if (permission !== "granted") return false;
  try {
    return localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

/** Only call from a user gesture in Settings. Permission belongs to this browser. */
export async function setReplyNotifications(enabled: boolean) {
  if (!enabled) {
    localStorage.removeItem(STORAGE_KEY);
    return;
  }
  const permission = notificationPermission();
  const result = permission === "default" ? await Notification.requestPermission() : permission;
  if (result === "granted") localStorage.setItem(STORAGE_KEY, "true");
}

function shouldNotify() {
  return (document.hidden || !document.hasFocus()) && replyNotificationsEnabled();
}

export function listenForReplyNotifications(openChat: (chatId: string) => void) {
  const onClick = (event: Event) => openChat((event as CustomEvent<string>).detail);
  const onMessage = (event: MessageEvent) => {
    if (event.data?.type === "reply-notifications/current-path") {
      event.ports[0]?.postMessage(window.location.pathname);
    }
  };
  window.addEventListener(OPEN_REPLY, onClick);
  navigator.serviceWorker?.addEventListener("message", onMessage);
  return () => {
    window.removeEventListener(OPEN_REPLY, onClick);
    navigator.serviceWorker?.removeEventListener("message", onMessage);
  };
}

export async function notifyLongReply(
  chatId: string,
  elapsedMs: number,
  summarize: (signal: AbortSignal) => Promise<string | null>,
) {
  if (elapsedMs < LONG_REPLY_SECONDS * 1000 || !shouldNotify()) return;
  // Only spend a model call for a deliverable alert. The user may return while it runs.
  const signal = AbortSignal.timeout(6_000);
  const summary = await withAbort(signal, () => summarize(signal)).catch(() => null);
  if (!shouldNotify()) return;
  const title = "Wingman";
  const options = { body: summary || "Your reply is ready.", icon: "/icon.png", tag: `wingman-reply-${chatId}` };
  try {
    const alert = new Notification(title, options);
    const dismiss = () => alert.close();
    alert.onclick = () => {
      window.focus();
      window.dispatchEvent(new CustomEvent(OPEN_REPLY, { detail: chatId }));
      dismiss();
    };
    window.addEventListener("focus", dismiss, { once: true });
    alert.onclose = () => window.removeEventListener("focus", dismiss);
  } catch (error) {
    // Some mobile browsers allow notifications only through a service worker.
    if (!(error instanceof TypeError) || !("serviceWorker" in navigator)) throw error;
    const registration = await navigator.serviceWorker.register("/reply-notifications-sw.js", {
      scope: "/__notifications__/",
    });
    await waitForActivation(registration, AbortSignal.timeout(10_000));
    if (shouldNotify()) await registration.showNotification(title, { ...options, data: { chatId } });
  }
}
