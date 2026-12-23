import { expect, type Page } from "@playwright/test";
import { test as backupTest } from "./helpers/backup-server";
import {
  connect,
  enableBackup,
  expectLocal,
  filePath,
  fixture,
  sync,
  withRestoredBackup,
} from "./helpers/backup-client";
import {
  cannotBlockStorage,
  cannotBlockStorageReason,
  firstPage,
  storageFixture,
  type StorageProfile,
} from "./helpers/storage-block";

const test = backupTest.extend(storageFixture);
test.skip(cannotBlockStorage, cannotBlockStorageReason);

const UNSAVED = "Some changes haven’t been saved";
const ready = (page: Page) => page.waitForFunction(() => !!window.syncSecurityE2E);
const saveChat = (page: Page, text: string, id: string) =>
  page.evaluate(
    ([text, id]) =>
      window.syncSecurityE2E.saveChat(text, id).then(
        () => "saved",
        (error: DOMException) => error.name,
      ),
    [text, id] as const,
  );
const messages = (page: Page, id: string) =>
  page.evaluate(async (id) => (await window.syncSecurityE2E.readChat(id))?.messages.length ?? 0, id);

test("retains edits and retries them from one notice without reloading", async ({ storage }) => {
  const seed = await storage.launch();
  await seed.route("**/config.json", (route) => route.fulfill({ json: { models: [] } }));
  const first = await firstPage(seed);
  await first.goto(fixture);
  await ready(first);
  expect(await saveChat(first, "written before the failure", "earlier")).toBe("saved");
  await seed.close();

  await storage.block("Paths");
  const context = await storage.launch();
  await context.route("**/config.json", (route) => route.fulfill({ json: { models: [] } }));
  const page = await firstPage(context);
  await page.goto(fixture);
  await ready(page);
  await page.evaluate(() => window.syncSecurityE2E.queueChat("kept while storage is blocked", "broken"));
  const notice = page.getByText(UNSAVED, { exact: true });
  const retry = page.getByRole("button", { name: "Retry saving" });
  await expect(notice).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Start fresh" })).toHaveCount(0);

  await retry.click();
  await expect(page.getByText("Retrying saves…")).toBeVisible();
  await expect(retry).toBeVisible();

  await storage.unblock();
  await retry.click();
  await expect.poll(() => messages(page, "broken")).toBe(1);
  await expect(page.getByText("Retrying saves…")).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  expect(await messages(page, "earlier")).toBe(1);
});

async function brokenBackedUpPage(storage: StorageProfile, backupServer: string) {
  const seed = await storage.launch();
  const { user } = await connect(seed, backupServer);
  const first = await firstPage(seed);
  await enableBackup(first);
  await first.evaluate(async (path) => {
    await window.syncSecurityE2E.saveChat("kept through broken storage");
    await window.syncSecurityE2E.save(path, "kept through broken storage");
  }, filePath);
  await sync(first);
  await seed.close();

  await storage.block("Origins");
  const context = await storage.launch();
  await connect(context, backupServer, user);
  const page = await firstPage(context);
  await page.goto(fixture);
  await expect(page.getByText("Backup needs attention", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start fresh" })).toHaveCount(0);
  return { context, page, user };
}

test("a backed-up browser whose storage can't be opened restores from backup after a reload", async ({
  storage,
  backupServer,
}) => {
  const { context, page, user } = await brokenBackedUpPage(storage, backupServer);

  await storage.unblock();
  await page.reload();
  await expect(page.getByText("Everything looks fine", { exact: true })).toBeVisible();
  await expectLocal(page, "kept through broken storage");

  await page.evaluate((path) => window.syncSecurityE2E.save(path, "saved after recovery"), filePath);
  await sync(page);
  await withRestoredBackup(context, backupServer, user, async (fresh) => {
    await expect
      .poll(() => fresh.evaluate((p) => window.syncSecurityE2E.read(p), filePath))
      .toBe("saved after recovery");
  });
});
