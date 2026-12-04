import { createHash } from "node:crypto";
import { errors, expect } from "@playwright/test";
import { connect, enableBackup, fixture } from "./helpers/backup-client";
import { test } from "./helpers/backup-server";

const MiB = 1024 * 1024;
const oversizedFile = "oversized.bin";

// Use a reduced V8 heap in this Chromium worker. Native Blob backing stores
// are outside that heap, so the file scenario also bounds single Blob reads.
test.use({ launchOptions: { args: ["--js-flags=--max-old-space-size=48"] } });

test("backs up a supported file and keeps an oversized file local in a low-memory tab", async ({
  page,
  context,
  backupServer,
}) => {
  await connect(context, backupServer);
  await enableBackup(page);

  await page.evaluate(
    async ({ oversizedFile, supportedBytes, oversizedBytes, maxReadBytes }) => {
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = function () {
        if (this.size > maxReadBytes) throw new RangeError("Test memory budget exceeded by a Blob read");
        return read.call(this);
      };

      // Write disk-backed fixtures without first allocating their contents.
      const root = await navigator.storage.getDirectory();
      const agents = await root.getDirectoryHandle("agents", { create: true });
      const folder = await agents.getDirectoryHandle("low-memory", { create: true });
      for (const [name, size] of [
        [oversizedFile, oversizedBytes],
        ["supported.bin", supportedBytes],
      ] as const) {
        const file = await folder.getFileHandle(name, { create: true });
        const writable = await file.createWritable();
        await writable.truncate(size);
        await writable.close();
      }
    },
    { oversizedFile, supportedBytes: 8 * MiB, oversizedBytes: 257 * MiB, maxReadBytes: 32 * MiB },
  );

  const supportedId = createHash("sha256").update("agents/low-memory/supported.bin").digest("hex");
  let uploaded = false;
  page.on("response", (response) => {
    if (
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname.endsWith(`/store/files/${supportedId}`)
    ) {
      uploaded ||= response.ok();
    }
  });
  await page.getByRole("button", { name: "Sync now", exact: true }).click();
  await page.getByText("1 file kept on this device only", { exact: true }).click();
  await expect(page.getByText(`agents/low-memory/${oversizedFile} exceeds the 256 MiB backup limit.`)).toBeVisible();
  await expect(page.getByText("Error details", { exact: true })).toBeHidden();
  await expect.poll(() => uploaded).toBe(true);
  expect(
    await page.evaluate(async (name) => {
      const root = await navigator.storage.getDirectory();
      const agents = await root.getDirectoryHandle("agents");
      const folder = await agents.getDirectoryHandle("low-memory");
      return (await (await folder.getFileHandle(name)).getFile()).size;
    }, oversizedFile),
  ).toBe(257 * MiB);
});

test("chat attachments are read one at a time and backed up after the response", async ({
  page,
  context,
  backupServer,
}) => {
  const { user } = await connect(context, backupServer);
  await enableBackup(page);
  await page.route("**/config.json", (route) =>
    route.fulfill({ json: { artifacts: {}, models: [], backup: { provider: "onedrive" } } }),
  );
  await page.route("**/api/v1/models", (route) =>
    route.fulfill({ json: { data: [{ id: "fixture", name: "Fixture" }] } }),
  );
  await page.goto("/tests/browser/fixtures/react-ui.html");
  const composer = page.getByRole("textbox", { name: "Chat message input" });
  await expect(composer).toBeEnabled();

  let reads = 0;
  let activeReads = 0;
  let peakReads = 0;
  await page.exposeFunction("recordAttachmentRead", (delta: number) => {
    if (delta > 0) reads++;
    activeReads += delta;
    peakReads = Math.max(peakReads, activeReads);
  });
  await page.evaluate(() => {
    const read = FileReader.prototype.readAsDataURL;
    const record = (window as unknown as { recordAttachmentRead(delta: number): Promise<void> }).recordAttachmentRead;
    FileReader.prototype.readAsDataURL = function (blob) {
      if (blob instanceof File && ["first.bin", "second.bin"].includes(blob.name)) {
        void record(1);
        this.addEventListener("loadend", () => void record(-1), { once: true });
      }
      return read.call(this, blob);
    };
  });
  const filenames = ["first.bin", "second.bin"];
  await page
    .locator('footer input[type="file"]')
    .setInputFiles(
      filenames.map((name) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.alloc(MiB, 65) })),
    );
  await composer.fill("Please inspect both files.");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  expect(reads).toBe(2);
  expect(peakReads).toBe(1);

  const chatId = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const chats = await root.getDirectoryHandle("chats");
    for await (const chat of chats.values()) {
      if (chat.kind === "directory") return chat.name;
    }
    throw new Error("No chat was saved");
  });
  const ids = filenames.map((name) => createHash("sha256").update(`chats/${chatId}/artifacts/${name}`).digest("hex"));
  const headers = { "X-Forwarded-User": user };
  const keystore = await page.request.get(`${backupServer}/api/v1/store/keystore`, { headers });
  expect(keystore.ok()).toBe(true);
  const { generation } = await keystore.json();
  const backedUpAttachments = async () => {
    const response = await page.request.get(`${backupServer}/api/v1/store/files`, {
      headers: { ...headers, "X-Backup-Generation": generation },
    });
    expect(response.ok()).toBe(true);
    const files: { id: string }[] = await response.json();
    return files.filter(({ id }) => ids.includes(id)).length;
  };
  expect(await backedUpAttachments()).toBe(0);
  await page.evaluate(() => window.reactUiE2E.finish("Files received."));
  await expect(page.getByText("Files received.", { exact: true })).toBeVisible();
  await expect.poll(backedUpAttachments).toBe(2);
});

test("backup settings stay responsive while checking a large local chat archive", async ({
  page,
  context,
  backupServer,
}) => {
  const { network } = await connect(context, backupServer);
  await enableBackup(page);
  await page.evaluate(async () => {
    await window.syncSecurityE2E.forgetUnlock();
    const root = await navigator.storage.getDirectory();
    const chats = await root.getDirectoryHandle("chats", { create: true });
    const messages = Array.from({ length: 16_000 }, (_, i) => ({
      id: `message-${i}`,
      role: "user",
      parts: [{ type: "text", content: `Message ${i} in a large local archive.` }],
    }));
    const manifest = JSON.stringify({ version: 2, created: null, updated: null, model: null, messages });
    for (let i = 0; i < 24; i++) {
      const chat = await chats.getDirectoryHandle(`archived-${i}`, { create: true });
      const file = await chat.getFileHandle("chat.json", { create: true });
      const writable = await file.createWritable();
      await writable.write(manifest);
      await writable.close();
    }
  });

  let manifestReads = 0;
  await page.exposeFunction("recordBackupManifestRead", () => {
    manifestReads++;
  });
  await page.addInitScript(() => {
    const read = File.prototype.text;
    const record = (window as unknown as { recordBackupManifestRead(): Promise<void> }).recordBackupManifestRead;
    File.prototype.text = async function () {
      if (this.name === "chat.json") await record();
      return read.call(this);
    };
  });

  let releaseCheck!: () => void;
  const checkBlocked = new Promise<void>((resolve) => (releaseCheck = resolve));
  network.interrupt = async (route) => {
    if (new URL(route.request().url()).pathname === "/me") await checkBlocked;
    return false;
  };
  try {
    await page.goto(fixture);
    await expect(page.getByText("Checking your backup", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Danger zone", exact: true }).click();
    await expect(page.getByRole("button", { name: "Reset online backup", exact: true })).toBeDisabled();
    // Keep the check pending long enough for an eager archive scan to exhaust
    // the reduced V8 heap. A native renderer crash fails this assertion.
    const crashed = await page.waitForEvent("crash", { timeout: 5_000 }).then(
      () => true,
      (error: unknown) => {
        if (error instanceof errors.TimeoutError) return false;
        throw error;
      },
    );
    expect(crashed, "the checking state should survive on a constrained renderer").toBe(false);
    expect(manifestReads).toBe(0);
  } finally {
    releaseCheck();
  }
  await expect(page.getByRole("button", { name: "Unlock backup", exact: true })).toBeVisible();
  await expect.poll(() => manifestReads).toBe(1);
  await expect(page.getByRole("button", { name: "Reset online backup", exact: true })).toBeEnabled();
});
