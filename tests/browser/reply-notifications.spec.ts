import { expect, test, type Page } from "@playwright/test";
import { finished, response, textItem } from "../../src/shared/lib/test-support/ai";

test.beforeEach(async ({ page }) => {
  await page.route("**/config.json", (route) =>
    route.fulfill({
      json: { models: [], navigation: true, artifacts: {}, chat: { summarizer: "fixture-summarizer" } },
    }),
  );
});

async function openSettings(page: Page) {
  await page.getByRole("button", { name: "Account menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Notifications", exact: true }).click();
  return page.getByRole("switch", { name: "Long replies" });
}

async function clickWorkerNotification(page: Page, chatId: string) {
  const worker = page
    .context()
    .serviceWorkers()
    .find((worker) => worker.url().endsWith("/reply-notifications-sw.js"))!;
  // Use real WindowClients and messaging. Only a native click can grant focus/openWindow.
  return worker.evaluate(async (chatId) => {
    const scope = self as unknown as {
      WindowClient: { prototype: { focus(): Promise<void> } };
      clients: { openWindow(url: string): Promise<void> };
    };
    const actions: string[] = [];
    scope.WindowClient.prototype.focus = async () => {
      actions.push("focus");
    };
    scope.clients.openWindow = async (url) => {
      actions.push(url);
    };
    let done: Promise<unknown> | undefined;
    self.dispatchEvent(
      Object.assign(new Event("notificationclick"), {
        notification: { data: { chatId }, close() {} },
        waitUntil(promise: Promise<unknown>) {
          done = promise;
        },
      }),
    );
    await done;
    return actions;
  }, chatId);
}

for (const useWorker of [false, true]) {
  test(`long replies use the ${useWorker ? "service worker" : "browser"} notification when away`, async ({ page }) => {
    const alerts: { title: string; body?: string; chatId?: string }[] = [];
    const summaries: string[] = [];
    const summary = "Prepared a quarterly report.";
    await page.route("**/api/v1/responses", async (route) => {
      const request = route.request().postDataJSON();
      expect(request).toMatchObject({ model: "fixture-summarizer", max_output_tokens: 256 });
      summaries.push(JSON.stringify(request.input));
      const stream = finished(response([textItem(JSON.stringify({ summary }))], { model: request.model }));
      await route.fulfill({ contentType: "text/event-stream", body: await stream.text() });
    });
    await page.exposeFunction("recordAlert", (title: string, options: NotificationOptions) => {
      alerts.push({ title, body: options.body, chatId: options.data?.chatId });
    });
    await page.addInitScript((useWorker) => {
      const record = (
        window as typeof window & { recordAlert: (title: string, options?: NotificationOptions) => Promise<void> }
      ).recordAlert;
      class TestNotification {
        static permission = "default";
        onclick?: () => void;
        static requestPermission() {
          TestNotification.permission = "granted";
          return Promise.resolve("granted");
        }
        constructor(title: string, options: NotificationOptions) {
          if (useWorker) throw new TypeError("Use a service worker");
          window.addEventListener("test-click-notification", () => this.onclick?.());
          void record(title, options);
        }
        close() {}
      }
      Object.defineProperty(window, "Notification", { value: TestNotification });
      ServiceWorkerRegistration.prototype.showNotification = record;
    }, useWorker);
    await page.goto("/tests/browser/fixtures/react-ui.html");
    const toggle = await openSettings(page);
    await expect(toggle).not.toBeChecked();
    expect(await page.evaluate(() => Notification.permission)).toBe("default");
    await toggle.click();
    await expect(toggle).toBeChecked();
    expect(await page.evaluate(() => localStorage.getItem("app_notifications"))).toBe("true");
    await page.getByRole("button", { name: "Close settings" }).click();

    const input = page.getByRole("textbox", { name: "Chat message input" });
    await input.fill("Private prompt");
    await input.press("Enter");
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
    await page.evaluate(() => {
      const now = performance.now.bind(performance);
      performance.now = () => now() + 31_000;
      Object.defineProperty(document, "hidden", { value: true, configurable: true });
      window.reactUiE2E.finish("Private answer");
    });
    await expect.poll(() => alerts).toMatchObject([{ title: "Wingman", body: summary }]);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain("Private answer");
    expect(summaries[0]).not.toContain("Private prompt");
    await page.evaluate(() => Reflect.deleteProperty(document, "hidden"));
    await expect(page.getByText("Private answer", { exact: true })).toBeVisible();
    const chatUrl = page.url();
    const chatId = new URL(chatUrl).pathname.split("/").at(-1)!;
    if (useWorker) {
      expect(alerts[0].chatId).toBe(chatId);
      // Creating a chat changed the route without loading a new document.
      expect(await clickWorkerNotification(page, chatId)).toEqual(["focus"]);
    }
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page).toHaveURL(/\/chat$/);
    if (useWorker) {
      expect(await clickWorkerNotification(page, chatId)).toEqual([chatUrl]);
    } else {
      await page.evaluate(() => window.dispatchEvent(new Event("test-click-notification")));
      await expect(page).toHaveURL(chatUrl);
      await expect(page.getByText("Private answer", { exact: true })).toBeVisible();
    }
    await openSettings(page);
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect(await page.evaluate(() => localStorage.getItem("app_notifications"))).toBeNull();
  });
}

test("resetting permission turns off the switch and allows a new permission request", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("app_notifications", "true");
    const status = new EventTarget();
    const query = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = (descriptor) =>
      descriptor.name === "notifications" ? Promise.resolve(status as PermissionStatus) : query(descriptor);
    const notifications = {
      permission: "granted",
      requestPermission() {
        this.permission = "granted";
        return Promise.resolve(this.permission);
      },
    };
    Object.defineProperty(window, "Notification", { value: notifications });
    window.addEventListener("test-reset-permission", () => {
      notifications.permission = "default";
      status.dispatchEvent(new Event("change"));
    });
  });
  await page.goto("/tests/browser/fixtures/react-ui.html");
  const toggle = await openSettings(page);
  await expect(toggle).toBeChecked();
  await page.evaluate(() => window.dispatchEvent(new Event("test-reset-permission")));
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(await page.evaluate(() => Notification.permission)).toBe("granted");
});

test("blocked notifications stay off and explain how to enable them", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "Notification", {
      value: { permission: "denied", requestPermission: () => Promise.reject(new Error("Unexpected prompt")) },
    });
  });
  await page.goto("/tests/browser/fixtures/react-ui.html");
  const toggle = await openSettings(page);
  await expect(toggle).toBeDisabled();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByText(/Notifications are blocked/)).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("app_notifications"))).toBeNull();
});
