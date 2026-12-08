import { expect, type Page } from "@playwright/test";
import { choosePin, connect, fixture, sync, withRestoredBackup } from "./helpers/backup-client";
import { test } from "./helpers/backup-server";
import type { Agent } from "../../src/features/agent/types/agent";

test.use({ actionTimeout: 30_000 });
test.describe.configure({ timeout: 900_000 });

const MiB = 1024 * 1024;
const dataModule = "/tests/browser/fixtures/large-backup-data.ts";
type DataModule = typeof import("./fixtures/large-backup-data");

const read = (page: Page, path: string) => page.evaluate((path) => window.syncSecurityE2E.read(path), path);
const save = (page: Page, path: string, text: string) =>
  page.evaluate(({ path, text }) => window.syncSecurityE2E.save(path, text), { path, text });
const remove = (page: Page, path: string) => page.evaluate((path) => window.syncSecurityE2E.removeFile(path), path);
const writeCsv = (page: Page, path: string, size: number) =>
  page.evaluate(
    async ({ dataModule, path, size }) => {
      const { writeCsv } = (await import(/* @vite-ignore */ dataModule)) as DataModule;
      return writeCsv(path, size);
    },
    { dataModule, path, size },
  );
const csvDigest = (page: Page, path: string) =>
  page.evaluate(
    async ({ dataModule, path }) => {
      const { csvDigest } = (await import(/* @vite-ignore */ dataModule)) as DataModule;
      return csvDigest(path);
    },
    { dataModule, path },
  );

test("unusual names, empty files and size boundaries restore byte for byte", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer, undefined, { stream: true });
  await page.goto(fixture);
  const named = {
    "agents/edge/Ünïcødé 名前 #%&+ (1).md": "Unicode, spaces and URL characters",
    "agents/edge/emoji 🚀 notes.md": "Emoji",
    "agents/edge/empty.txt": "",
    "chats/edge-chat/artifacts/nested/deep/path/report.html": "<h1>Nested artifact</h1>",
  };
  for (const [path, text] of Object.entries(named)) await save(page, path, text);
  // Just around the 4 MiB batch limit.
  const sized = {
    "agents/edge/below-batch.csv": 4 * MiB - 64,
    "agents/edge/above-batch.csv": 4 * MiB + 64,
  };
  const digests: Record<string, unknown> = {};
  for (const [path, size] of Object.entries(sized)) digests[path] = await writeCsv(page, path, size);
  await choosePin(page);
  await sync(page);
  await expect(page.getByText(/kept on this device only/)).toBeHidden();

  await withRestoredBackup(
    context,
    backupServer,
    user,
    async (device) => {
      for (const [path, text] of Object.entries(named)) await expect.poll(() => read(device, path)).toBe(text);
      for (const path of Object.keys(sized)) {
        await expect.poll(() => csvDigest(device, path)).toEqual(digests[path]);
      }
    },
    { stream: true },
  );
});

test("two devices uploading at the same time both converge", async ({ page, context, backupServer }) => {
  const { user } = await connect(context, backupServer);
  await page.goto(fixture);
  await save(page, "agents/shared/seed.md", "seed");
  await choosePin(page);
  await withRestoredBackup(context, backupServer, user, async (device) => {
    const paths = (prefix: string) => Array.from({ length: 60 }, (_, i) => `agents/${prefix}/note-${i}.md`);
    await page.evaluate(async (paths) => {
      for (const path of paths) await window.syncSecurityE2E.save(path, `from A: ${path}`);
    }, paths("device-a"));
    await device.evaluate(async (paths) => {
      for (const path of paths) await window.syncSecurityE2E.save(path, `from B: ${path}`);
    }, paths("device-b"));
    await Promise.all([sync(page), sync(device)]);
    await sync(page);
    await sync(device);
    for (const [owner, prefix] of [
      ["A", "device-a"],
      ["B", "device-b"],
    ]) {
      for (const path of paths(prefix)) {
        expect(await read(page, path)).toBe(`from ${owner}: ${path}`);
        expect(await read(device, path)).toBe(`from ${owner}: ${path}`);
      }
    }
  });
});

test("a file recreated on one device after another deleted it survives on both", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer);
  const path = "agents/edge/recreated.md";
  await page.goto(fixture);
  await save(page, path, "original");
  await choosePin(page);
  await withRestoredBackup(context, backupServer, user, async (device) => {
    await expect.poll(() => read(device, path)).toBe("original");
    await remove(page, path);
    await sync(page);
    await save(device, path, "recreated on B");
    await sync(device);
    await sync(page);
    expect(await read(page, path)).toBe("recreated on B");
    expect(await read(device, path)).toBe("recreated on B");

    await remove(device, path);
    await sync(device);
    await sync(page);
    expect(await read(page, path)).toBeUndefined();
    expect(await read(device, path)).toBeUndefined();
  });
});

test("agent documents with embeddings and a chat with artifacts follow deletion rules", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer);
  const agent: Agent = {
    id: "edge-agent",
    name: "Edge agent",
    instructions: "Answer from the attached handbook.",
    skills: [],
    plugins: [],
    tools: [],
    files: [
      {
        id: "handbook",
        name: "Handbook.txt",
        uploadedAt: new Date("2026-01-01"),
        status: "completed",
        progress: 100,
        text: "Chapter one. Chapter two.",
        segments: [
          { text: "Chapter one.", vector: [0.25, 0.5, 0.75] },
          { text: "Chapter two.", vector: [1, 0.5, 0] },
        ],
      },
    ],
  };
  const kept = "kept-chat";
  const removed = "removed-chat";
  await page.goto(fixture);
  await page.evaluate(
    async ({ agent, kept, removed }) => {
      await window.syncSecurityE2E.saveAgent(agent);
      await window.syncSecurityE2E.saveChat("Chat whose artifact changes on B", kept);
      await window.syncSecurityE2E.saveChat("Chat deleted everywhere", removed);
      await window.syncSecurityE2E.save(`chats/${kept}/artifacts/plan.md`, "plan v1");
      await window.syncSecurityE2E.save(`chats/${removed}/artifacts/plan.md`, "plan v1");
    },
    { agent, kept, removed },
  );
  await choosePin(page);
  await sync(page);

  await withRestoredBackup(context, backupServer, user, async (device) => {
    await expect
      .poll(async () => (await device.evaluate(() => window.syncSecurityE2E.readAgents()))[0]?.files?.[0])
      .toMatchObject({ text: "Chapter one. Chapter two.", segments: agent.files![0].segments });
    await expect.poll(() => read(device, `chats/${kept}/artifacts/plan.md`)).toBe("plan v1");
    await expect.poll(() => read(device, `chats/${removed}/artifacts/plan.md`)).toBe("plan v1");

    // B edits an artifact without syncing, then A deletes both chats.
    await save(device, `chats/${kept}/artifacts/plan.md`, "plan v2, only on B");
    await page.evaluate(
      async ({ kept, removed }) => {
        await window.syncSecurityE2E.removeChat(kept);
        await window.syncSecurityE2E.removeChat(removed);
      },
      { kept, removed },
    );
    await sync(page);
    await sync(device);
    await sync(device);

    expect(await device.evaluate((id) => window.syncSecurityE2E.readChat(id), removed)).toBeUndefined();
    expect(await read(device, `chats/${removed}/artifacts/plan.md`)).toBeUndefined();
    expect(await read(device, `chats/${kept}/artifacts/plan.md`)).toBe("plan v2, only on B");
    expect(await device.evaluate((id) => window.syncSecurityE2E.readChat(id), kept)).toBeDefined();

    await sync(page);
    await expect.poll(() => read(page, `chats/${kept}/artifacts/plan.md`)).toBe("plan v2, only on B");
    expect(await read(page, `chats/${removed}/artifacts/plan.md`)).toBeUndefined();
  });
});
