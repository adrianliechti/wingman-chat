import { expect, type Page } from "@playwright/test";
import { choosePin, connect, createPin, fixture, sync, withRestoredBackup } from "./helpers/backup-client";
import { test } from "./helpers/backup-server";

const MiB = 1024 * 1024;
const dataModule = "/tests/browser/fixtures/large-backup-data.ts";
type DataModule = typeof import("./fixtures/large-backup-data");

const snapshot = (page: Page) =>
  page.evaluate(async (path) => {
    const { archiveSnapshot } = (await import(/* @vite-ignore */ path)) as DataModule;
    return archiveSnapshot();
  }, dataModule);

const digest = (page: Page, path: string) =>
  page.evaluate(
    async ({ dataModule, path }) => {
      const { csvDigest } = (await import(/* @vite-ignore */ dataModule)) as DataModule;
      return csvDigest(path);
    },
    { dataModule, path },
  );

test("first backup with a second tab open preserves 128 chats, 60 agents and large documents", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer, undefined, { stream: true });
  await page.goto(fixture);
  const documents = [
    { name: "transactions.csv", size: 64 * MiB },
    { name: "historical-transactions.csv", size: 128 * MiB },
    { name: "oversized-export.csv", size: 257 * MiB },
  ].map((entry, index) => ({ ...entry, path: `chats/archive-${index}/artifacts/${entry.name}` }));
  const oversized = documents[2].path;
  const expected = await page.evaluate(
    async ({ dataModule, documents }) => {
      const { seedArchive, writeCsv } = (await import(/* @vite-ignore */ dataModule)) as DataModule;
      await seedArchive(
        128,
        60,
        documents.map(({ name }) => name),
      );
      const digests = [];
      for (const { path, size } of documents) digests.push(await writeCsv(path, size));
      return digests;
    },
    { dataModule, documents },
  );
  const initial = await snapshot(page);
  expect(initial).toMatchObject({ chats: 128, agents: 60 });

  const peer = await context.newPage();
  await peer.goto("/");
  await peer.getByRole("button", { name: "Open sidebar", exact: true }).filter({ visible: true }).click();
  const chatRow = peer.getByRole("button", { name: "Research chat 0", exact: true });
  await expect(chatRow).toBeVisible();
  await page.bringToFront();

  const uploads: string[] = [];
  page.on("request", (request) => {
    if (["POST", "PUT"].includes(request.method()))
      uploads.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  await choosePin(page);
  await page.getByText("1 file kept on this device only", { exact: true }).click();
  await expect(page.getByText(`${oversized} exceeds the 256 MiB backup limit.`)).toBeVisible();
  expect(uploads.filter((upload) => upload === "POST /api/v1/store/chats/append").length).toBeGreaterThan(1);
  // Small files share one batch; the large documents upload on their own.
  expect(uploads.filter((upload) => upload === "POST /api/v1/store/files").length).toBeGreaterThan(0);
  expect(uploads.filter((upload) => upload.startsWith("PUT /api/v1/store/files/")).length).toBeGreaterThan(1);
  await peer.bringToFront();
  await expect(chatRow).toBeVisible();
  await peer.getByRole("button", { name: "Close sidebar", exact: true }).click();
  await peer.getByRole("button", { name: "Manage agents", exact: true }).click();
  await expect(peer.getByRole("button", { name: "Research agent 59", exact: true })).toBeVisible();
  expect(await snapshot(peer)).toEqual(initial);
  for (const [index, { path }] of documents.entries()) expect(await digest(peer, path)).toEqual(expected[index]);

  await withRestoredBackup(
    context,
    backupServer,
    user,
    async (device) => {
      await expect.poll(() => snapshot(device)).toEqual(initial);
      for (const [index, { path }] of documents.slice(0, 2).entries()) {
        await expect.poll(() => digest(device, path)).toEqual(expected[index]);
      }
      expect(await digest(device, oversized)).toBeNull();
    },
    { stream: true },
  );
});

test("a 32 MiB chat document survives a lost upload acknowledgement and restores after reload", async ({
  page,
  context,
  backupServer,
}) => {
  const { network, user } = await connect(context, backupServer);
  const chatId = "document-chat";
  const filename = "research.csv";
  await page.goto(fixture);
  const attachment = await page.evaluate(
    async ({ dataModule, chatId, filename, size }) => {
      const { seedArchive, seedDocumentAttachment } = (await import(/* @vite-ignore */ dataModule)) as DataModule;
      await seedArchive(16, 8);
      return seedDocumentAttachment(chatId, filename, size);
    },
    { dataModule, chatId, filename, size: 32 * MiB },
  );
  const initial = await snapshot(page);
  expect(initial).toMatchObject({ chats: 17, agents: 8 });
  const uploadPath = `/api/v1/store/blobs/${attachment.blobId}`;
  let uploads = 0;
  let committed = false;
  network.interrupt = async (route) => {
    const request = route.request();
    if (request.method() !== "PUT" || new URL(request.url()).pathname !== uploadPath) return false;
    if (++uploads !== 1) return false;
    const response = await route.fetch({
      url: `${backupServer}${uploadPath}`,
      headers: { ...request.headers(), "X-Forwarded-User": user },
      timeout: 120_000,
    });
    committed = response.ok();
    await route.abort("connectionreset");
    return true;
  };

  await createPin(page);
  await expect(page.getByText("Backup needs attention", { exact: true })).toBeVisible();
  expect(committed).toBe(true);
  expect(await digest(page, attachment.path)).toEqual(attachment.digest);
  expect(await snapshot(page)).toEqual(initial);

  await page.reload();
  await sync(page);
  expect(uploads).toBe(1);
  await withRestoredBackup(context, backupServer, user, async (device) => {
    await expect.poll(() => snapshot(device)).toEqual(initial);
    expect(await digest(device, attachment.path)).toEqual(attachment.digest);
  });
});
