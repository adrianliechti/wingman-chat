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

for (const useWorker of [false, true]) {
  test(`long replies use the ${useWorker ? "service worker" : "browser"} notification when away`, async ({ page }) => {
    const alerts: { title: string; body: string }[] = [];
    const summaries: string[] = [];
    const summary = "Prepared a quarterly report.";
    await page.route("**/api/v1/responses", async (route) => {
      const request = route.request().postDataJSON();
      expect(request).toMatchObject({ model: "fixture-summarizer", max_output_tokens: 256 });
      summaries.push(JSON.stringify(request.input));
      const stream = finished(response([textItem(JSON.stringify({ summary }))], { model: request.model }));
      await route.fulfill({ contentType: "text/event-stream", body: await stream.text() });
    });
    await page.exposeFunction("recordAlert", (title: string, body: string) => alerts.push({ title, body }));
    await page.addInitScript((useWorker) => {
      const record = (window as typeof window & { recordAlert: (title: string, body?: string) => Promise<void> })
        .recordAlert;
      class TestNotification {
        static permission = "default";
        static requestPermission() {
          TestNotification.permission = "granted";
          return Promise.resolve("granted");
        }
        constructor(title: string, options: NotificationOptions) {
          if (useWorker) throw new TypeError("Use a service worker");
          void record(title, options.body);
        }
        close() {}
      }
      Object.defineProperty(window, "Notification", { value: TestNotification });
      ServiceWorkerRegistration.prototype.showNotification = (title, options) => record(title, options?.body);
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
    await expect.poll(() => alerts).toEqual([{ title: "Wingman", body: summary }]);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain("Private answer");
    expect(summaries[0]).not.toContain("Private prompt");
    await page.evaluate(() => Reflect.deleteProperty(document, "hidden"));
    await expect(page.getByText("Private answer", { exact: true })).toBeVisible();
    await openSettings(page);
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect(await page.evaluate(() => localStorage.getItem("app_notifications"))).toBeNull();
  });
}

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
