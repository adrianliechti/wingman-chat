import { expect, type Page } from "@playwright/test";
import { test } from "./helpers/backup-server";
import {
  connect,
  enableBackup,
  expectLocal,
  filePath,
  fixture,
  matchesUpload,
  pin,
  restore,
  sync,
  withRestoredBackup,
} from "./helpers/backup-client";

test.use({ actionTimeout: 30_000 });
test.setTimeout(90_000);

async function openPeer(page: Page) {
  const peer = await page.context().newPage();
  await peer.goto(fixture);
  await expect(peer.getByText("Everything looks fine", { exact: true })).toBeVisible();
  await sync(peer);
  return peer;
}

test("three tabs concurrently back up separate chats and files without dropping shared tracking", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer);
  await enableBackup(page);
  const tabs = [page, await openPeer(page), await openPeer(page)];
  for (let round = 0; round < 3; round++) {
    await Promise.all(
      tabs.map((tab, index) =>
        tab.evaluate(
          async ({ index, round }) => {
            const text = `tab ${index}, revision ${round}`;
            await window.syncSecurityE2E.saveChat(text, `chat-tab-${index}`);
            await window.syncSecurityE2E.save(`agents/tab-${index}/AGENTS.md`, text);
          },
          { index, round },
        ),
      ),
    );
    await Promise.all(tabs.map(sync));
  }
  const tracking = await page.evaluate(async () => ({
    chats: JSON.parse((await window.syncSecurityE2E.read("_sync/state.json"))!),
    files: JSON.parse((await window.syncSecurityE2E.read("_sync/files.json"))!),
  }));
  expect(Object.keys(tracking.chats.heads).sort()).toEqual(["chat-tab-0", "chat-tab-1", "chat-tab-2"]);
  expect(Object.keys(tracking.files.entries).sort()).toEqual(tabs.map((_, index) => `agents/tab-${index}/AGENTS.md`));
  await withRestoredBackup(context, backupServer, user, async (restored) => {
    for (let index = 0; index < tabs.length; index++) {
      const text = `tab ${index}, revision 2`;
      await expect
        .poll(() =>
          restored.evaluate(
            async (index) => ({
              chat: await window.syncSecurityE2E.readChat(`chat-tab-${index}`),
              file: await window.syncSecurityE2E.read(`agents/tab-${index}/AGENTS.md`),
            }),
            index,
          ),
        )
        .toMatchObject({
          chat: { messages: [{ role: "user", parts: [{ type: "text", content: text }] }] },
          file: text,
        });
    }
  });
});

for (const upload of ["chat", "file"] as const) {
  for (const outcome of ["acknowledged", "closed before commit", "closed after commit"] as const) {
    test(`${upload}: a peer keeps newer edits when the uploading tab is ${outcome}`, async ({
      page,
      context,
      backupServer,
    }) => {
      const { network, user } = await connect(context, backupServer);
      await enableBackup(page);
      const peer = await openPeer(page);
      let captured = false;
      let held = false;
      let attempts = 0;
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => (release = resolve));
      network.interrupt = async (route) => {
        if (!matchesUpload(route, upload)) return false;
        attempts++;
        if (captured) return false;
        captured = true;
        const request = route.request();
        expect(request.frame().page()).toBe(page);
        const response =
          outcome === "closed after commit"
            ? await route.fetch({
                url: `${backupServer}${new URL(request.url()).pathname}`,
                headers: { ...request.headers(), "X-Forwarded-User": user },
              })
            : undefined;
        if (response) expect(response.ok()).toBe(true);
        held = true;
        await blocked;
        if (outcome === "acknowledged") return false;
        await route.abort("connectionreset");
        return true;
      };
      try {
        await page.evaluate(async (path) => {
          await window.syncSecurityE2E.saveChat("older in-flight revision");
          await window.syncSecurityE2E.save(path, "older in-flight revision");
        }, filePath);
        await expect.poll(() => held).toBe(true);
        await peer.evaluate(async (path) => {
          await window.syncSecurityE2E.saveChat("newer revision from peer");
          await window.syncSecurityE2E.save(path, "newer revision from peer");
        }, filePath);
        await expectLocal(peer, "newer revision from peer");
        await peer.getByRole("button", { name: "Sync now", exact: true }).click();
        // Prove actual contention on native cross-tab locks before allowing the upload to finish.
        await expect
          .poll(() =>
            peer.evaluate(
              async (kind) =>
                (await navigator.locks.query()).pending?.some((lock) =>
                  kind === "chat" ? lock.name?.endsWith(":reset-chat") : lock.name?.startsWith("wingman:file-sync:"),
                ),
              upload,
            ),
          )
          .toBe(true);
        expect(attempts).toBe(1);
        if (outcome !== "acknowledged") await page.close();
        release();
        await expect(peer.getByRole("button", { name: "Sync now", exact: true })).toBeEnabled();
        await sync(peer);
        await expectLocal(peer, "newer revision from peer");
        await restore(context, backupServer, user, "newer revision from peer");
      } finally {
        release();
        network.interrupt = undefined;
      }
    });
  }
}

test("a stale peer deletes another tab's chat and directory without resurrecting them during concurrent syncs", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer);
  await enableBackup(page);
  const peer = await openPeer(page);
  await page.evaluate(async () => {
    await window.syncSecurityE2E.saveChat("keep this chat", "kept-chat");
    await window.syncSecurityE2E.saveChat("delete this chat", "deleted-chat");
    await window.syncSecurityE2E.save("agents/kept/AGENTS.md", "keep this file");
    await window.syncSecurityE2E.save("agents/deleted/AGENTS.md", "remove this file");
    await window.syncSecurityE2E.save("agents/deleted/nested/file.txt", "remove this too");
    await window.syncSecurityE2E.save("agents/single.md", "remove individually");
  });
  await sync(page);
  await peer.evaluate(async () => {
    await window.syncSecurityE2E.removeChat("deleted-chat");
    await window.syncSecurityE2E.removeDirectory("agents/deleted");
    await window.syncSecurityE2E.removeFile("agents/single.md");
  });
  await Promise.all([sync(page), sync(peer)]);
  for (const tab of [page, peer]) {
    const remaining = await tab.evaluate(async () => ({
      chat: await window.syncSecurityE2E.readChat("deleted-chat"),
      file: await window.syncSecurityE2E.read("agents/deleted/AGENTS.md"),
      nested: await window.syncSecurityE2E.read("agents/deleted/nested/file.txt"),
      single: await window.syncSecurityE2E.read("agents/single.md"),
    }));
    expect(remaining).toEqual({ chat: undefined, file: undefined, nested: undefined, single: undefined });
  }
  await withRestoredBackup(context, backupServer, user, async (restored) => {
    await expect
      .poll(() =>
        restored.evaluate(async () => ({
          keptChat: await window.syncSecurityE2E.readChat("kept-chat"),
          deletedChat: await window.syncSecurityE2E.readChat("deleted-chat"),
          keptFile: await window.syncSecurityE2E.read("agents/kept/AGENTS.md"),
          deletedFile: await window.syncSecurityE2E.read("agents/deleted/AGENTS.md"),
          nested: await window.syncSecurityE2E.read("agents/deleted/nested/file.txt"),
          single: await window.syncSecurityE2E.read("agents/single.md"),
        })),
      )
      .toMatchObject({
        keptChat: { messages: [{ role: "user", parts: [{ type: "text", content: "keep this chat" }] }] },
        keptFile: "keep this file",
        deletedChat: undefined,
        deletedFile: undefined,
        nested: undefined,
        single: undefined,
      });
  });
});

test("an OPFS File snapshot becomes unreadable once another tab rewrites the file", async ({ page }) => {
  await page.goto(fixture);
  const peer = await page.context().newPage();
  await peer.goto(fixture);
  await page.evaluate(() => window.syncSecurityE2E.save("race/snapshot.txt", "before"));
  await page.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("race");
    (window as unknown as { snapshot: File }).snapshot = await (await dir.getFileHandle("snapshot.txt")).getFile();
  });
  await peer.evaluate(() => window.syncSecurityE2E.save("race/snapshot.txt", "after"));
  const stale = await page.evaluate(() =>
    (window as unknown as { snapshot: File }).snapshot.text().then(
      () => "readable",
      (error: DOMException) => error.name,
    ),
  );
  expect(stale).toBe("NotReadableError");
  expect(await page.evaluate(() => window.syncSecurityE2E.read("race/snapshot.txt"))).toBe("after");
});

test("restoring a backup succeeds while a second tab keeps rewriting the files being restored", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer);
  await enableBackup(page);
  const paths = Array.from({ length: 12 }, (_, i) => `agents/race-${i}/AGENTS.md`);
  await page.evaluate(async (paths) => {
    for (const [i, path] of paths.entries()) {
      await window.syncSecurityE2E.save(path, `backed up ${i}`);
      await window.syncSecurityE2E.saveChat(`backed up chat ${i}`, `race-chat-${i}`);
    }
  }, paths);
  await sync(page);

  const device = await context.browser()!.newContext({ baseURL: new URL(page.url()).origin });
  try {
    await connect(device, backupServer, user);
    const restoring = await device.newPage();
    const readErrors: string[] = [];
    restoring.on("console", (message) => {
      if (/NotReadableError|NotFoundError|changed since it was read|could not be found/.test(message.text()))
        readErrors.push(message.text());
    });
    await restoring.goto(fixture);
    const writer = await device.newPage();
    await writer.goto(fixture);
    await writer.evaluate(async (paths) => {
      for (const path of paths) await window.syncSecurityE2E.save(path, "seed");
    }, paths);
    const writes = writer.evaluate(async (paths) => {
      const state = window as unknown as { stopWriting?: boolean };
      let count = 0;
      while (!state.stopWriting) {
        await Promise.all(paths.map((path) => window.syncSecurityE2E.save(path, `writer ${count}`)));
        count++;
      }
      return count;
    }, paths);

    await restoring.getByRole("button", { name: "Restore backup", exact: true }).click();
    await restoring.getByLabel("PIN", { exact: true }).fill(pin);
    await restoring.getByRole("button", { name: "Restore backup", exact: true }).click();
    await expect(restoring.getByRole("button", { name: "Change PIN" })).toBeVisible();
    await expect
      .poll(() =>
        restoring.evaluate(() =>
          window.syncSecurityE2E
            .readChat("race-chat-0")
            .then(JSON.stringify)
            .catch(() => ""),
        ),
      )
      .toContain("backed up chat 0");
    // Keep writing while the initial file restore runs; it cannot settle until the writes stop.
    await restoring.waitForTimeout(3_000);
    await writer.evaluate(() => {
      (window as unknown as { stopWriting?: boolean }).stopWriting = true;
    });
    expect(await writes).toBeGreaterThan(0);
    await sync(restoring);

    expect(readErrors).toEqual([]);
    const tracked = await restoring.evaluate(async () =>
      Object.keys(JSON.parse((await window.syncSecurityE2E.read("_sync/files.json"))!).entries),
    );
    expect(tracked).toEqual(expect.arrayContaining(paths));
    for (let i = 0; i < paths.length; i++) {
      await expect
        .poll(() =>
          restoring.evaluate((id) => window.syncSecurityE2E.readChat(id).then(JSON.stringify), `race-chat-${i}`),
        )
        .toContain(`backed up chat ${i}`);
    }
  } finally {
    await device.close();
  }
});
