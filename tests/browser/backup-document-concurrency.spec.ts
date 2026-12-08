import { expect, type BrowserContext, type Page } from "@playwright/test";
import type { Agent } from "../../src/features/agent/types/agent";
import { choosePin, connect, fixture, sync, unlockRestoredBackup, withRestoredBackup } from "./helpers/backup-client";
import { test } from "./helpers/backup-server";

async function restorePeer(context: BrowserContext, page: Page, server: string, user: string) {
  const device = await context.browser()!.newContext({ baseURL: new URL(page.url()).origin });
  const { network } = await connect(device, server, user);
  const peer = await device.newPage();
  await unlockRestoredBackup(peer);
  return { device, network, peer };
}

test("a local-only document survives a remote chat deletion and backs up after retry", async ({
  page,
  context,
  backupServer,
}) => {
  const { network, user } = await connect(context, backupServer);
  await page.goto(fixture);
  await page.evaluate(() => window.syncSecurityE2E.saveChat("Shared chat", "audit-chat"));
  const backedUpPath = "chats/audit-chat/artifacts/shared.txt";
  await page.evaluate((path) => window.syncSecurityE2E.save(path, "a previously backed-up document"), backedUpPath);
  await choosePin(page);
  await sync(page);
  const { device, peer } = await restorePeer(context, page, backupServer, user);
  try {
    expect(await peer.evaluate(() => window.syncSecurityE2E.readChat("audit-chat"))).toBeDefined();
    network.interrupt = async (route) => {
      const request = route.request();
      const method = request.method();
      if (!request.url().includes("/api/v1/store/files") || (method !== "POST" && method !== "PUT")) return false;
      await route.fulfill({ status: 503, body: "File uploads interrupted" });
      return true;
    };
    const path = "chats/audit-chat/artifacts/local-draft.txt";
    await page.evaluate((path) => window.syncSecurityE2E.save(path, "only copy"), path);
    expect(await page.evaluate((path) => window.syncSecurityE2E.read(path), path)).toBe("only copy");
    expect(await page.evaluate(() => window.syncSecurityE2E.read("chats/audit-chat/target.json"))).toBeUndefined();
    await page.getByRole("button", { name: "Sync now", exact: true }).click();
    await expect(page.getByText("Backup needs attention", { exact: true })).toBeVisible();
    const deletion = peer.waitForResponse((response) => {
      return response.request().method() === "DELETE" && response.url().endsWith("/store/chats/audit-chat");
    });
    await peer.evaluate(() => window.syncSecurityE2E.removeChat("audit-chat"));
    expect((await deletion).ok()).toBe(true);
    await sync(peer);

    // Reconcile file tombstones while the local chat has yet to see its deletion.
    const sessionModule = "/src/shared/lib/storeSession.ts";
    await page.evaluate(async (modulePath) => {
      const { getSession } = (await import(modulePath)) as typeof import("../../src/shared/lib/storeSession");
      const session = getSession();
      if (session.status !== "ready") throw new Error("Backup session was not ready");
      await session.files.fullSync();
    }, sessionModule);
    expect(await page.evaluate((path) => window.syncSecurityE2E.read(path), backedUpPath)).toBe(
      "a previously backed-up document",
    );
    const pull = page.waitForResponse(
      (response) => response.request().method() === "GET" && response.url().endsWith("/store/chats"),
    );
    const syncButton = page.getByRole("button", { name: "Sync now", exact: true });
    await syncButton.click();
    expect(await (await pull).json()).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "audit-chat", deleted: true })]),
    );
    await expect(syncButton).toBeEnabled();
    expect(await page.evaluate(() => window.syncSecurityE2E.readChat("audit-chat"))).toBeDefined();
    expect(await page.evaluate((path) => window.syncSecurityE2E.read(path), path)).toBe("only copy");

    await page.reload();
    network.interrupt = undefined;
    await sync(page);
    await withRestoredBackup(context, backupServer, user, async (restored) => {
      expect(await restored.evaluate(() => window.syncSecurityE2E.readChat("audit-chat"))).toBeDefined();
      expect(await restored.evaluate((path) => window.syncSecurityE2E.read(path), path)).toBe("only copy");
      expect(await restored.evaluate((path) => window.syncSecurityE2E.read(path), backedUpPath)).toBe(
        "a previously backed-up document",
      );
    });
  } finally {
    await device.close();
  }
});

test("documents added to the same agent independently survive sync, rename and restore", async ({
  page,
  context,
  backupServer,
}) => {
  const agent: Agent = { id: "audit-agent", name: "Audit agent", skills: [], plugins: [], tools: [] };
  const withDocument = (id: string): Agent => ({
    ...agent,
    files: [{ id, name: `${id}.txt`, text: id, progress: 100, status: "completed", uploadedAt: new Date() }],
  });
  const localMembership = (page: Page) =>
    page.evaluate(async () => (await window.syncSecurityE2E.readAgents())[0]?.files?.map((file) => file.id).sort());
  const { user } = await connect(context, backupServer);
  await page.goto(fixture);
  await page.evaluate((agent) => window.syncSecurityE2E.saveAgent(agent), agent);
  await choosePin(page);
  const { device, network, peer } = await restorePeer(context, page, backupServer, user);
  try {
    network.offline = true;
    await page.evaluate((agent) => window.syncSecurityE2E.saveAgent(agent), withDocument("first"));
    await sync(page);
    await peer.evaluate((agent) => window.syncSecurityE2E.saveAgent(agent), withDocument("second"));
    expect(await localMembership(page)).toEqual(["first"]);
    expect(await localMembership(peer)).toEqual(["second"]);
    network.offline = false;
    await sync(peer);
    await sync(page);
    await expect.poll(() => localMembership(page)).toEqual(["first", "second"]);
    const path = "agents/audit-agent/files/first/content.txt";
    expect(await page.evaluate((path) => window.syncSecurityE2E.read(path), path)).toBe("first");
    await page.evaluate(async () => {
      const module = "/src/features/agent/lib/agentStorage.ts";
      const { updateStoredAgent } = (await import(
        /* @vite-ignore */ module
      )) as typeof import("../../src/features/agent/lib/agentStorage");
      await updateStoredAgent("audit-agent", (agent) => ({ ...agent, name: "Renamed agent" }));
    });
    expect(await page.evaluate((path) => window.syncSecurityE2E.read(path), path)).toBe("first");
    await sync(page);
    await sync(peer);
    expect(await peer.evaluate((path) => window.syncSecurityE2E.read(path), path)).toBe("first");
    await withRestoredBackup(context, backupServer, user, async (restored) => {
      expect(await localMembership(restored)).toEqual(["first", "second"]);
      expect(await restored.evaluate((path) => window.syncSecurityE2E.read(path), path)).toBe("first");
      await restored.evaluate(async () => {
        const module = "/src/features/agent/lib/agentStorage.ts";
        const { updateStoredAgent } = (await import(
          /* @vite-ignore */ module
        )) as typeof import("../../src/features/agent/lib/agentStorage");
        await updateStoredAgent("audit-agent", (agent) => ({
          ...agent,
          files: agent.files?.filter((file) => file.id !== "first"),
        }));
      });
      await sync(restored);
    });
    await sync(page);
    expect(await localMembership(page)).toEqual(["second"]);
    expect(await page.evaluate((path) => window.syncSecurityE2E.read(path), path)).toBeUndefined();
  } finally {
    await device.close();
  }
});
