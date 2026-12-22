// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { notifyLongReply, replyNotificationsEnabled, setReplyNotifications } from "./replyNotifications";

const show = vi.fn();
const close = vi.fn();
const requestPermission = vi.fn();
const summarize = vi.fn(async () => "Prepared the quarterly report.");

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermission = requestPermission;
  close = close;
  constructor(title: string, options: NotificationOptions) {
    show(title, options);
  }
}

beforeEach(() => {
  vi.stubGlobal("Notification", FakeNotification);
  FakeNotification.permission = "granted";
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  window.dispatchEvent(new Event("focus"));
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("requires an explicit opt-in even with permission and respects disabling immediately", async () => {
  await notifyLongReply("chat", 60_000, summarize);
  await setReplyNotifications(true);
  expect(localStorage.getItem("app_notifications")).toBe("true");
  await setReplyNotifications(false);
  await notifyLongReply("chat", 60_000, summarize);
  expect(summarize).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
  expect(requestPermission).not.toHaveBeenCalled();
});

it("asks only when enabling and stays off if the user dismisses or denies permission", async () => {
  FakeNotification.permission = "default";
  requestPermission.mockResolvedValueOnce("default").mockResolvedValueOnce("denied");
  await notifyLongReply("chat", 60_000, summarize);
  expect(requestPermission).not.toHaveBeenCalled();
  await setReplyNotifications(true);
  await setReplyNotifications(true);
  expect(requestPermission).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem("app_notifications")).toBeNull();
});

it("skips quick replies and visible, focused tabs, then dismisses the alert on return", async () => {
  await setReplyNotifications(true);
  await notifyLongReply("chat", 29_999, summarize);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  await notifyLongReply("chat", 30_000, summarize);
  expect(show).not.toHaveBeenCalled();
  expect(summarize).not.toHaveBeenCalled();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await notifyLongReply("chat", 30_000, summarize);
  expect(summarize).toHaveBeenCalledOnce();
  expect(show).toHaveBeenCalledWith("Wingman", expect.objectContaining({ body: "Prepared the quarterly report." }));
  expect(show).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event("focus"));
  expect(close).toHaveBeenCalledOnce();
});

it("does not prompt or notify when permission was revoked or the API is unavailable", async () => {
  await setReplyNotifications(true);
  expect(replyNotificationsEnabled()).toBe(true);
  FakeNotification.permission = "default";
  expect(replyNotificationsEnabled()).toBe(false);
  await notifyLongReply("chat", 45_000, summarize);
  FakeNotification.permission = "denied";
  expect(replyNotificationsEnabled()).toBe(false);
  await notifyLongReply("chat", 45_000, summarize);
  vi.stubGlobal("Notification", undefined);
  expect(replyNotificationsEnabled()).toBe(false);
  await notifyLongReply("chat", 45_000, summarize);
  expect(summarize).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
  expect(requestPermission).not.toHaveBeenCalled();
});

it("uses a generic alert when summarization fails or times out", async () => {
  await setReplyNotifications(true);
  await notifyLongReply("chat", 45_000, summarize.mockRejectedValueOnce(new Error("Unavailable")));
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
  await notifyLongReply("chat", 45_000, summarize);
  expect(show).toHaveBeenCalledTimes(2);
  expect(show).toHaveBeenCalledWith("Wingman", expect.objectContaining({ body: "Your reply is ready." }));
});

it("skips a late notification if the user returns or disables notifications", async () => {
  await setReplyNotifications(true);
  await notifyLongReply("chat", 45_000, async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    return "Done";
  });
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await notifyLongReply("chat", 45_000, async () => {
    await setReplyNotifications(false);
    return "Done";
  });
  expect(show).not.toHaveBeenCalled();
});
