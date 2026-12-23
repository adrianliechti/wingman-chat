import { expect, test as base, type Page } from "@playwright/test";
import {
  cannotBlockStorage,
  cannotBlockStorageReason,
  INVALID_STATE,
  storageFixture,
  type StorageProfile,
} from "./helpers/storage-block";

type Outcome = { ok: true; value: unknown } | { ok: false; name: string; message: string };

const test = base.extend(storageFixture);
test.skip(cannotBlockStorage, cannotBlockStorageReason);

async function launch(storage: StorageProfile) {
  const context = await storage.launch();
  const page = await context.newPage();
  await page.goto("/tests/browser/fixtures/interpreter.html");
  return { context, page };
}

function native(page: Page, operation: "getDirectory" | "write" | "list"): Promise<Outcome> {
  return page.evaluate(async (operation) => {
    try {
      const root = await navigator.storage.getDirectory();
      if (operation === "write") {
        const writable = await (await root.getFileHandle("profile.json", { create: true })).createWritable();
        await writable.write("{}");
        await writable.close();
      }
      const names: string[] = [];
      if (operation === "list") for await (const name of root.keys()) names.push(name);
      return { ok: true, value: operation === "list" ? names.sort() : undefined };
    } catch (error) {
      const { name, message } = error as DOMException;
      return { ok: false, name, message };
    }
  }, operation);
}

function app(page: Page, operation: "read" | "write"): Promise<Outcome> {
  return page.evaluate(async (operation) => {
    const modulePath = "/src/shared/lib/opfs.ts";
    const opfs = (await import(/* @vite-ignore */ modulePath)) as typeof import("../../src/shared/lib/opfs");
    try {
      if (operation === "read") return { ok: true, value: await opfs.readJson("profile.json") };
      return { ok: true, value: await opfs.writeJson("profile.json", { name: "Recovered" }) };
    } catch (error) {
      const { name, message } = error as DOMException;
      return { ok: false, name, message };
    }
  }, operation);
}

async function blockedPage(storage: StorageProfile, database: "Origins" | "Paths"): Promise<Page> {
  const seed = await launch(storage);
  await seed.page.evaluate(async () => {
    const modulePath = "/src/shared/lib/opfs.ts";
    const opfs = (await import(/* @vite-ignore */ modulePath)) as typeof import("../../src/shared/lib/opfs");
    await opfs.writeJson("chats/one/chat.json", { id: "one", title: "Saved" });
    await opfs.writeJson("_sync/files.json", { entries: {} });
  });
  await seed.context.close();
  await storage.block(database);
  return (await launch(storage)).page;
}

const blocked = { ok: false, name: "InvalidStateError", message: INVALID_STATE };

test("Chromium fails writes with InvalidStateError while its OPFS path database is unreadable", async ({ storage }) => {
  const page = await blockedPage(storage, "Paths");

  expect(await native(page, "write")).toEqual(blocked);
  expect(await native(page, "list")).toEqual(blocked);
});

test("Chromium fails getDirectory with InvalidStateError while its OPFS origin database is unreadable", async ({
  storage,
}) => {
  const page = await blockedPage(storage, "Origins");

  expect(await native(page, "getDirectory")).toEqual(blocked);
  await storage.unblock();
  // Chromium does not retry the failed open with the original origin directory.
  expect(await native(page, "list")).toEqual({ ok: true, value: [] });
});

test("the app saves again in the same page, with the earlier data intact, once the OPFS path database is writable", async ({
  storage,
}) => {
  const page = await blockedPage(storage, "Paths");

  expect(await app(page, "write")).toMatchObject({ ok: false, name: "InvalidStateError" });
  await storage.unblock();
  expect(await app(page, "write")).toEqual({ ok: true, value: undefined });
  expect(await native(page, "list")).toEqual({ ok: true, value: ["_sync", "chats", "profile.json"] });
});

test("the app opens a working store in the same page once the OPFS origin database is readable again", async ({
  storage,
}) => {
  const page = await blockedPage(storage, "Origins");

  expect(await app(page, "read")).toMatchObject({ ok: false, name: "InvalidStateError" });
  await storage.unblock();
  expect(await app(page, "write")).toEqual({ ok: true, value: undefined });
  expect(await app(page, "read")).toEqual({ ok: true, value: { name: "Recovered" } });
  // Chromium discarded the earlier data when it failed to open the database.
  expect(await native(page, "list")).toEqual({ ok: true, value: ["profile.json"] });
});

test("a browser using recovery storage keeps that data and can delete both local stores", async ({ storage }) => {
  const { context, page } = await launch(storage);
  await page.evaluate(async () => {
    const original = await navigator.storage.getDirectory();
    await original.getFileHandle("original.txt", { create: true });
    const root = await (await navigator.storageBuckets!.open("wingman-recovery")).getDirectory();
    const writable = await (await root.getFileHandle("profile.json", { create: true })).createWritable();
    await writable.write('{"name":"Moved"}');
    await writable.close();
    localStorage.setItem("wingman:storage-bucket", "wingman-recovery");
  });
  await context.close();

  const restarted = (await launch(storage)).page;
  expect(await app(restarted, "read")).toEqual({ ok: true, value: { name: "Moved" } });
  expect(await app(restarted, "write")).toEqual({ ok: true, value: undefined });
  expect(await native(restarted, "list")).toEqual({ ok: true, value: ["original.txt"] });

  const recoveryFiles = await restarted.evaluate(async () => {
    const modulePath = "/src/shared/lib/opfs.ts";
    const opfs = (await import(/* @vite-ignore */ modulePath)) as typeof import("../../src/shared/lib/opfs");
    await opfs.clearAll();
    const root = await (await navigator.storageBuckets!.open("wingman-recovery")).getDirectory();
    const names: string[] = [];
    for await (const name of root.keys()) names.push(name);
    return names;
  });
  expect(recoveryFiles).toEqual([]);
  expect(await native(restarted, "list")).toEqual({ ok: true, value: [] });
});
