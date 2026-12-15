// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { notifyLongReply, setReplyNotifications } from "./replyNotifications";

const show = vi.fn();
const close = vi.fn();
const requestPermission = vi.fn();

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
  await notifyLongReply("chat", 60_000);
  await setReplyNotifications(true);
  expect(localStorage.getItem("app_notifications")).toBe("true");
  await setReplyNotifications(false);
  await notifyLongReply("chat", 60_000);
  expect(show).not.toHaveBeenCalled();
  expect(requestPermission).not.toHaveBeenCalled();
});

it("asks only when enabling and stays off if the user dismisses or denies permission", async () => {
  FakeNotification.permission = "default";
  requestPermission.mockResolvedValueOnce("default").mockResolvedValueOnce("denied");
  await notifyLongReply("chat", 60_000);
  expect(requestPermission).not.toHaveBeenCalled();
  await setReplyNotifications(true);
  await setReplyNotifications(true);
  expect(requestPermission).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem("app_notifications")).toBeNull();
});

it("skips quick replies and visible, focused tabs, then dismisses the alert on return", async () => {
  await setReplyNotifications(true);
  await notifyLongReply("chat", 29_999);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  await notifyLongReply("chat", 30_000);
  expect(show).not.toHaveBeenCalled();
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await notifyLongReply("chat", 30_000);
  expect(show).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event("focus"));
  expect(close).toHaveBeenCalledOnce();
});

it("does not prompt or notify when permission was revoked or the API is unavailable", async () => {
  await setReplyNotifications(true);
  FakeNotification.permission = "denied";
  await notifyLongReply("chat", 45_000);
  vi.stubGlobal("Notification", undefined);
  await notifyLongReply("chat", 45_000);
  expect(show).not.toHaveBeenCalled();
  expect(requestPermission).not.toHaveBeenCalled();
});
