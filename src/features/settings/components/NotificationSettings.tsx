import { ToggleLeft, ToggleRight } from "lucide-react";
import { useEffect, useState } from "react";
import { notify } from "@/shared/lib/notify";
import {
  LONG_REPLY_SECONDS,
  notificationPermission,
  replyNotificationsEnabled,
  setReplyNotifications,
} from "../lib/replyNotifications";

function readSettings() {
  const permission = notificationPermission();
  return { enabled: replyNotificationsEnabled(permission), permission };
}

export function NotificationSettings() {
  const [{ enabled, permission }, setSettings] = useState(readSettings);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    const refresh = () => setSettings(readSettings());
    const controller = new AbortController();
    const { signal } = controller;
    navigator.permissions
      ?.query?.({ name: "notifications" })
      .then((status) => {
        if (signal.aborted) return;
        status.addEventListener("change", refresh, { signal });
        refresh();
      })
      .catch(() => {
        // Browsers without notification permission queries refresh on return.
      });
    window.addEventListener("focus", refresh, { signal });
    window.addEventListener("storage", refresh, { signal });
    document.addEventListener("visibilitychange", refresh, { signal });
    return () => controller.abort();
  }, []);

  const toggle = async () => {
    setPending(true);
    try {
      await setReplyNotifications(!enabled);
      setSettings(readSettings());
    } catch (error) {
      notify.error("Couldn’t update notifications", error);
    } finally {
      setPending(false);
    }
  };

  const unavailable = permission === "unsupported" || permission === "denied";
  return (
    <div className="space-y-2">
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-describedby="long-reply-description"
        disabled={pending || unavailable}
        onClick={toggle}
        className="flex min-h-10 w-full items-center justify-between gap-3 rounded-md text-left text-sm font-medium text-neutral-700 disabled:cursor-not-allowed disabled:opacity-60 dark:text-neutral-300"
      >
        Long replies
        <span className={enabled ? "text-emerald-600 dark:text-emerald-400" : "text-neutral-400 dark:text-neutral-500"}>
          {enabled ? <ToggleRight size={22} /> : <ToggleLeft size={22} />}
        </span>
      </button>
      <p id="long-reply-description" className="text-sm leading-relaxed text-neutral-500 dark:text-neutral-400">
        Notify me when a reply takes at least {LONG_REPLY_SECONDS} seconds and finishes while I’m in another tab or app.
        Keep Wingman open in the background. Alerts include an AI summary that may appear on your lock screen.
      </p>
      {unavailable && (
        <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
          {permission === "denied"
            ? "Notifications are blocked. Allow them in your browser’s site settings."
            : "Notifications are unavailable in this browser or connection."}
        </p>
      )}
    </div>
  );
}
