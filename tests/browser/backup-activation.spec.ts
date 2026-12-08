import { expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { test } from "./helpers/backup-server";
import {
  choosePin,
  connect,
  createPin,
  fixture,
  sync,
  unlockBackup,
  withRestoredBackup,
} from "./helpers/backup-client";
import type { Agent } from "../../src/features/agent/types/agent";
import type { ServerFileMeta } from "../../src/shared/lib/storeClient";

test.use({ actionTimeout: 15_000 });

const chatId = "workshop-chat";
const chatMessage = "Chat saved during the workshop";
const agent = {
  id: "workshop-agent",
  name: "Workshop agent",
  instructions: "Summarize the workshop notes.",
  skills: [],
  plugins: [],
  tools: [],
} satisfies Agent;
const agentPath = `agents/${agent.id}/AGENTS.md`;
const workspace = { agent: { name: agent.name, instructions: agent.instructions }, chat: chatMessage };

async function seedWorkspace(page: Page) {
  await page.evaluate(
    async ({ agent, chatId, chatMessage }) => {
      await window.syncSecurityE2E.saveAgent(agent);
      await window.syncSecurityE2E.saveChat(chatMessage, chatId, { customTitle: chatMessage });
    },
    { agent, chatId, chatMessage },
  );
  await expectWorkspace(page, workspace);
}

async function expectWorkspace(page: Page, expected: Partial<typeof workspace>) {
  await expect
    .poll(() =>
      page.evaluate(
        async ({ agentId, chatId }) => {
          const agent = (await window.syncSecurityE2E.readAgents()).find((item) => item.id === agentId);
          const chat = await window.syncSecurityE2E.readChat(chatId);
          const part = chat?.messages[0]?.parts[0];
          return {
            agent: agent && { name: agent.name, instructions: agent.instructions },
            chat: chat && (part?.type === "text" ? part.content : null),
          };
        },
        { agentId: agent.id, chatId },
      ),
    )
    .toEqual(expected);
}

async function deactivate(page: Page) {
  await page.getByRole("button", { name: "Backup options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Deactivate backup", exact: true }).click();
  await expect(page.getByRole("button", { name: "Unlock backup", exact: true })).toBeVisible();
}

async function expectInitialUpload(page: Page) {
  // Wait for the automatic upload; a manual sync would mask a setup regression.
  await expect.poll(() => page.evaluate(() => window.syncSecurityE2E.read("_sync/files.json"))).toContain(agentPath);
  await expect
    .poll(() => page.evaluate((id) => window.syncSecurityE2E.read(`chats/${id}/target.json`), chatId))
    .toBeUndefined();
}

async function openWorkspaceInPeer(page: Page) {
  const peer = await page.context().newPage();
  // Keep the editor stale to exercise a tab that missed the change announcement.
  await peer.addInitScript(() => {
    const Channel = window.BroadcastChannel;
    window.BroadcastChannel = class extends Channel {
      constructor(name: string) {
        super(name === "wingman:storage-restored" ? "test:missed-storage-changes" : name);
      }
    };
  });
  await peer.goto("/");
  const openSidebar = peer.getByRole("button", { name: "Open sidebar", exact: true }).filter({ visible: true });
  await openSidebar.click();
  await peer.getByRole("button", { name: chatMessage, exact: true }).click();
  await expect(peer.locator('[data-role="user"]').getByText(chatMessage, { exact: true })).toBeVisible();
  await peer.getByRole("button", { name: "Close sidebar", exact: true }).click();
  await peer.getByRole("button", { name: "Manage agents", exact: true }).click();
  const agentRow = peer.getByRole("button", { name: agent.name, exact: true });
  await expect(agentRow).toBeVisible();
  return { peer, openSidebar, agentRow };
}

async function renameInPeer(peer: Page, current: string, name: string) {
  await peer.getByRole("menuitem", { name: "Rename" }).click();
  const input = peer.locator("input:focus");
  await expect(input).toHaveValue(current);
  await input.fill(name);
  await input.press("Enter");
}

test("first activation keeps existing chats and agents and backs them up automatically", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer);
  await page.clock.install();
  await page.goto(fixture);
  await seedWorkspace(page);
  await choosePin(page);
  await expectInitialUpload(page);
  const idleListing = page.waitForResponse(
    (response) => response.request().method() === "GET" && response.url().endsWith("/api/v1/store/files"),
  );
  await page.clock.fastForward(5 * 60_000);
  expect((await idleListing).ok()).toBe(true);
  await expectWorkspace(page, workspace);
  await page.reload();
  await expect(page.getByText("Everything looks fine", { exact: true })).toBeVisible();
  await expectWorkspace(page, workspace);
  await withRestoredBackup(context, backupServer, user, (device) => expectWorkspace(device, workspace));
});

for (const blockChats of [false, true]) {
  test(`interrupted initial ${blockChats ? "chat and agent uploads leave both missing" : "agent uploads leave only agents missing"} on a fresh browser`, async ({
    page,
    context,
    backupServer,
  }) => {
    const { network, user } = await connect(context, backupServer);
    network.interrupt = async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const fileUpload =
        (path === "/api/v1/store/files" && request.method() === "POST") ||
        (path.startsWith("/api/v1/store/files/") && request.method() === "PUT");
      const chatUpload = path.startsWith("/api/v1/store/chats/") && request.method() === "POST";
      if (!fileUpload && !(blockChats && chatUpload)) return false;
      await route.fulfill({ status: 503, body: "Initial backup upload interrupted" });
      return true;
    };
    await page.goto(fixture);
    await seedWorkspace(page);
    await createPin(page);
    await expect(page.getByText("Backup needs attention", { exact: true })).toBeVisible();
    if (!blockChats) {
      await expect
        .poll(() => page.evaluate((id) => window.syncSecurityE2E.read(`chats/${id}/target.json`), chatId))
        .toBeUndefined();
    }
    await page.reload();
    await expect(page.getByText("Backup needs attention", { exact: true })).toBeVisible();
    await expectWorkspace(page, workspace);

    await withRestoredBackup(context, backupServer, user, async (device) => {
      await sync(device);
      await expectWorkspace(device, blockChats ? {} : { chat: chatMessage });
    });

    network.interrupt = undefined;
    await sync(page);
    await withRestoredBackup(context, backupServer, user, (device) => expectWorkspace(device, workspace));
  });
}

for (const deleteChat of [false, true]) {
  test(`unlocking applies a deletion from another device for ${deleteChat ? "agents and chats" : "agents only"}`, async ({
    page,
    context,
    backupServer,
  }) => {
    const { user } = await connect(context, backupServer);
    await page.goto(fixture);
    await seedWorkspace(page);
    await choosePin(page);
    await sync(page);
    await deactivate(page);

    await withRestoredBackup(context, backupServer, user, async (device) => {
      await expectWorkspace(device, workspace);
      await device.evaluate(
        async ({ agentId, chatId, deleteChat }) => {
          await window.syncSecurityE2E.removeAgent(agentId);
          if (deleteChat) await window.syncSecurityE2E.removeChat(chatId);
        },
        { agentId: agent.id, chatId, deleteChat },
      );
      await sync(device);
    });

    await expectWorkspace(page, workspace);
    await unlockBackup(page, "Unlock backup");
    await expectWorkspace(page, deleteChat ? {} : { chat: chatMessage });
    expect(await page.evaluate((path) => window.syncSecurityE2E.read(path), agentPath)).toBeUndefined();
  });
}

test("idle sync keeps local agents when it receives the initial empty backup listing again", async ({
  page,
  context,
  backupServer,
}) => {
  const { network, user } = await connect(context, backupServer);
  await page.clock.install();
  await page.goto(fixture);
  await seedWorkspace(page);
  const filesPath = "/api/v1/store/files";
  const chatsPath = "/api/v1/store/chats";
  const initialListings = [filesPath, chatsPath].map((path) =>
    page.waitForResponse((response) => response.request().method() === "GET" && response.url().endsWith(path)),
  );
  await choosePin(page);
  const [files, chats] = await Promise.all(initialListings.map(async (request) => (await request).json()));
  expect(files).toEqual([]);
  expect(chats).toEqual([]);
  await expectInitialUpload(page);
  await expectWorkspace(page, workspace);

  network.interrupt = async (route) => {
    const request = route.request();
    if (request.method() !== "GET") return false;
    const url = new URL(request.url());
    if ((url.pathname !== filesPath && url.pathname !== chatsPath) || url.searchParams.has("deleted")) return false;
    // Replay the server's genuine first response from before the uploads.
    await route.fulfill({ json: url.pathname === filesPath ? files : chats });
    return true;
  };
  const currentFile = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === filesPath &&
      new URL(response.url()).searchParams.has("deleted"),
  );
  await page.clock.fastForward(5 * 60_000);
  expect((await currentFile).status()).toBe(200);
  await expect(page.getByText("Everything looks fine", { exact: true })).toBeVisible();
  await expectWorkspace(page, workspace);
  await withRestoredBackup(context, backupServer, user, (device) => expectWorkspace(device, workspace));

  network.interrupt = undefined;
  await page.clock.fastForward(5 * 60_000);
  await expect(page.getByText("Everything looks fine", { exact: true })).toBeVisible();
  await expectWorkspace(page, workspace);
});

test("a stale listing keeps a recreated agent and a confirmed deletion applies across missed updates", async ({
  page,
  context,
  backupServer,
}) => {
  const { network, user } = await connect(context, backupServer);
  await page.goto(fixture);
  await seedWorkspace(page);
  const removedPath = "agents/retired-notes.md";
  await page.evaluate((path) => window.syncSecurityE2E.save(path, "Delete this on the other device"), removedPath);
  await choosePin(page);
  await sync(page);
  await page.evaluate((id) => window.syncSecurityE2E.removeAgent(id), agent.id);
  await sync(page);

  const filesPath = "/api/v1/store/files";
  const listedAfterDeletion = page.waitForResponse(
    (response) => response.request().method() === "GET" && response.url().endsWith(filesPath),
  );
  await sync(page);
  const oldListing: ServerFileMeta[] = await (await listedAfterDeletion).json();
  const id = createHash("sha256").update(agentPath).digest("hex");
  expect(oldListing.some((entry) => entry.id === id)).toBe(false);

  const recreated = { ...agent, instructions: "Instructions for the recreated agent" };
  await page.evaluate((value) => window.syncSecurityE2E.saveAgent(value), recreated);
  await sync(page);
  await withRestoredBackup(context, backupServer, user, async (device) => {
    await expect.poll(() => device.evaluate((path) => window.syncSecurityE2E.read(path), removedPath)).toBeDefined();
    await device.evaluate(
      (path) => window.syncSecurityE2E.save(path, "A newer version only this device saw"),
      removedPath,
    );
    await sync(device);
    await device.evaluate((path) => window.syncSecurityE2E.removeFile(path), removedPath);
    await sync(device);
  });
  expect(await page.evaluate((path) => window.syncSecurityE2E.read(path), removedPath)).toBe(
    "Delete this on the other device",
  );

  network.interrupt = async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET" || url.pathname !== filesPath) return false;
    const response = await route.fetch({
      url: `${backupServer}${filesPath}${url.search}`,
      headers: { ...request.headers(), "X-Forwarded-User": user },
    });
    const body: ServerFileMeta[] | { files: ServerFileMeta[]; deleted: string[] } = await response.json();
    const current = Array.isArray(body) ? body : body.files;
    expect(current.some((entry) => entry.id === id)).toBe(true);
    const stale = current.filter((entry) => entry.id !== id);
    await route.fulfill({ json: Array.isArray(body) ? stale : { ...body, files: stale } });
    return true;
  };
  const confirmDeletion = page.waitForResponse(
    (response) => response.request().method() === "GET" && new URL(response.url()).searchParams.has("deleted"),
  );
  await page.getByRole("button", { name: "Sync now", exact: true }).click();
  expect((await confirmDeletion).status()).toBe(200);
  await expect(page.getByText("Everything looks fine", { exact: true })).toBeVisible();
  const retained = { ...workspace, agent: { name: recreated.name, instructions: recreated.instructions } };
  await expectWorkspace(page, retained);
  expect(await page.evaluate((path) => window.syncSecurityE2E.read(path), removedPath)).toBeUndefined();

  network.interrupt = undefined;
  await sync(page);
  await withRestoredBackup(context, backupServer, user, (device) => expectWorkspace(device, retained));
});

test("first activation backs up old local chats before their retention window starts", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer);
  await context.unroute("**/config.json");
  await context.route("**/config.json", (route) =>
    route.fulfill({ json: { models: [], backup: { provider: "onedrive" }, chat: { retentionDays: 30 } } }),
  );
  await page.clock.install();
  await page.goto(fixture);
  await seedWorkspace(page);
  const oldChatId = "old-workshop-chat";
  await page.evaluate(
    (id) => window.syncSecurityE2E.saveChat("An old local chat", id, { updated: "2020-01-01" }),
    oldChatId,
  );
  expect(await page.evaluate((id) => window.syncSecurityE2E.readChat(id), oldChatId)).toBeDefined();

  await choosePin(page);
  await sync(page);
  await expectWorkspace(page, workspace);
  const checkOldChat = (tab: Page) =>
    expect
      .poll(() => tab.evaluate((id) => window.syncSecurityE2E.readChat(id).then(JSON.stringify), oldChatId))
      .toContain("An old local chat");
  await checkOldChat(page);
  await withRestoredBackup(context, backupServer, user, checkOldChat);

  await page.clock.fastForward(31 * 24 * 60 * 60_000);
  await expect.poll(() => page.evaluate((id) => window.syncSecurityE2E.readChat(id), oldChatId)).toBeUndefined();
});

test("a peer opened before activation sees chats and agents without a reload", async ({
  page,
  context,
  backupServer,
}) => {
  await connect(context, backupServer);
  await page.goto(fixture);
  const peer = await context.newPage();
  await peer.goto("/");
  const manageAgents = peer.getByRole("button", { name: "Manage agents", exact: true });
  const openSidebar = peer.getByRole("button", { name: "Open sidebar", exact: true }).filter({ visible: true });
  await expect(peer.getByRole("button", { name: "Backup is off — click to turn on", exact: true })).toBeVisible();
  await manageAgents.click();
  await expect(peer.getByRole("heading", { name: "No agents yet" })).toBeVisible();

  await seedWorkspace(page);
  await choosePin(page);
  await expectInitialUpload(page);
  await expectWorkspace(page, workspace);

  await peer.bringToFront();
  await expect(peer.getByRole("button", { name: agent.name, exact: true })).toBeVisible();
  await peer.getByRole("button", { name: "Close agent", exact: true }).click();
  await openSidebar.click();
  await expect(peer.getByText(chatMessage, { exact: true })).toBeVisible();

  await page.evaluate(
    async ({ agentId, chatId }) => {
      await window.syncSecurityE2E.removeAgent(agentId);
      await window.syncSecurityE2E.removeChat(chatId);
    },
    { agentId: agent.id, chatId },
  );
  await expect(peer.getByText(chatMessage, { exact: true })).toHaveCount(0);
  await peer.getByRole("button", { name: "Close sidebar", exact: true }).click();
  await manageAgents.click();
  await expect(peer.getByRole("heading", { name: "No agents yet" })).toBeVisible();
});

test("a delayed keystore 404 in a peer causes a fresh activation to lock on both tabs", async ({
  page,
  context,
  backupServer,
}) => {
  const { network, user } = await connect(context, backupServer);
  await page.goto(fixture);
  await seedWorkspace(page);
  const peer = await context.newPage();
  let held = false;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  network.interrupt = async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (held || request.frame().page() !== peer || request.method() !== "GET" || pathname !== "/api/v1/store/keystore")
      return false;
    const response = await route.fetch({
      url: `${backupServer}${pathname}`,
      headers: { ...request.headers(), "X-Forwarded-User": user },
    });
    expect(response.status()).toBe(404);
    held = true;
    await blocked;
    await route.fulfill({ response });
    return true;
  };

  try {
    await peer.goto(fixture);
    await expect.poll(() => held).toBe(true);
    await choosePin(page);
    await expectInitialUpload(page);
  } finally {
    release();
  }

  for (const tab of [page, peer]) {
    await expect(tab.getByRole("button", { name: "Unlock backup", exact: true })).toBeVisible();
    await expectWorkspace(tab, workspace);
  }
  await withRestoredBackup(context, backupServer, user, (device) => expectWorkspace(device, workspace));
});

test("renames from a pre-activation tab preserve newer chat and agent content", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer);
  await page.goto(fixture);
  await seedWorkspace(page);
  const { peer, openSidebar, agentRow } = await openWorkspaceInPeer(page);

  const newerText = "Later edits from the first tab";
  await page.evaluate(
    async ({ agent, chatId, newerText }) => {
      await window.syncSecurityE2E.saveAgent({ ...agent, instructions: newerText });
      await window.syncSecurityE2E.appendChat(newerText, "data:image/png;base64,QQ==", chatId);
    },
    { agent, chatId, newerText },
  );
  await choosePin(page);
  await expectInitialUpload(page);
  await withRestoredBackup(context, backupServer, user, async (device) => {
    await expectWorkspace(device, { ...workspace, agent: { name: agent.name, instructions: newerText } });
    expect(await device.evaluate((id) => window.syncSecurityE2E.readChat(id), chatId)).toMatchObject({
      messages: [{ role: "user" }, { parts: [{ type: "text", content: newerText }, expect.anything()] }],
    });
  });

  const renamedAgent = "Agent renamed in the older tab";
  await agentRow.locator("..").getByRole("button", { name: "More options" }).click();
  await renameInPeer(peer, agent.name, renamedAgent);
  await peer.getByRole("button", { name: "Close agent", exact: true }).click();

  const renamedChat = "Chat renamed in the older tab";
  await openSidebar.click();
  await peer.getByRole("button", { name: `Chat options for ${chatMessage}`, exact: true }).click();
  await renameInPeer(peer, chatMessage, renamedChat);

  const expectRenamedWorkspace = async (tab: Page) => {
    await expectWorkspace(tab, { ...workspace, agent: { name: renamedAgent, instructions: newerText } });
    await expect
      .poll(() => tab.evaluate((id) => window.syncSecurityE2E.readChat(id), chatId))
      .toMatchObject({
        customTitle: renamedChat,
        messages: [
          { role: "user", parts: [{ type: "text", content: chatMessage }] },
          { parts: [{ type: "text", content: newerText }, expect.anything()] },
        ],
      });
  };
  await expectRenamedWorkspace(page);
  await sync(page);
  await withRestoredBackup(context, backupServer, user, expectRenamedWorkspace);
});

test("renames in a stale tab do not recreate a chat or agent deleted in another tab", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer);
  await page.goto(fixture);
  await seedWorkspace(page);
  const { peer, openSidebar, agentRow } = await openWorkspaceInPeer(page);
  await choosePin(page);
  await expectInitialUpload(page);
  await page.evaluate(
    async ({ agentId, chatId }) => {
      await window.syncSecurityE2E.removeAgent(agentId);
      await window.syncSecurityE2E.removeChat(chatId);
    },
    { agentId: agent.id, chatId },
  );
  await sync(page);

  await agentRow.locator("..").getByRole("button", { name: "More options" }).click();
  await renameInPeer(peer, agent.name, "Renamed deleted agent");
  await expect(peer.getByRole("heading", { name: "No agents yet" })).toBeVisible();
  await peer.getByRole("button", { name: "Close agent", exact: true }).click();

  await openSidebar.click();
  await peer.getByRole("button", { name: `Chat options for ${chatMessage}`, exact: true }).click();
  await renameInPeer(peer, chatMessage, "Renamed deleted chat");
  await expect(
    peer.getByRole("button", { name: /^(Chat saved during the workshop|Renamed deleted chat)$/ }),
  ).toHaveCount(0);

  await expectWorkspace(page, {});
  await sync(page);
  await withRestoredBackup(context, backupServer, user, async (device) => {
    await sync(device);
    await expectWorkspace(device, {});
  });
});
