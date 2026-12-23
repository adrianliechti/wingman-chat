import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type {
  BrowserContext,
  Fixtures,
  Page,
  PlaywrightTestArgs,
  PlaywrightTestOptions,
  PlaywrightWorkerArgs,
} from "@playwright/test";

export const INVALID_STATE =
  "An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.";

const canBlockStorage = process.platform === "win32" || process.getuid?.() !== 0;

/** Installed browser to reproduce with, e.g. "msedge" for the users' Edge. */
const storageBrowserChannel = process.env.STORAGE_BROWSER_CHANNEL || undefined;

export const cannotBlockStorage = ({ browserName }: { browserName: string }) =>
  browserName !== "chromium" || !canBlockStorage;
export const cannotBlockStorageReason = "Needs Chromium's OPFS backing store and a non-root user";

export const firstPage = async (context: BrowserContext): Promise<Page> =>
  context.pages()[0] ?? (await context.newPage());

export interface StorageProfile {
  launch(): Promise<BrowserContext>;
  block(database: "Origins" | "Paths"): Promise<void>;
  unblock(): Promise<void>;
}

export const storageFixture: Fixtures<
  { storage: StorageProfile },
  object,
  PlaywrightTestArgs & PlaywrightTestOptions,
  PlaywrightWorkerArgs
> = {
  storage: async ({ playwright, baseURL }, use, info) => {
    const profile = info.outputPath("profile");
    const contexts: BrowserContext[] = [];
    let release: (() => Promise<void>) | undefined;
    const unblock = async () => {
      await release?.();
      release = undefined;
    };
    await use({
      async launch() {
        const context = await playwright.chromium.launchPersistentContext(profile, {
          baseURL,
          channel: storageBrowserChannel,
        });
        contexts.push(context);
        return context;
      },
      async block(database) {
        release = await blockStorage(storageDatabase(profile, database));
      },
      unblock,
    });
    await unblock();
    for (const context of contexts) await context.close();
  },
};

/** Chromium's per-profile LevelDB that maps origins to OPFS directories, or one origin's path index. */
function storageDatabase(profile: string, name: "Origins" | "Paths"): string {
  const root = path.join(profile, "Default", "File System");
  if (name === "Origins") return path.join(root, "Origins");
  const found = fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .find((entry) => entry.isDirectory() && entry.name === "Paths");
  if (!found) throw new Error("OPFS path database not found");
  return path.join(found.parentPath, found.name);
}

/** Make a database unopenable for the browser; resolves to a function that undoes it. */
async function blockStorage(directory: string): Promise<() => Promise<void>> {
  if (process.platform !== "win32") {
    fs.chmodSync(directory, 0);
    return async () => fs.chmodSync(directory, 0o755);
  }
  // Hold every file without sharing, as antivirus or a sync client can.
  const script = [
    `$handles = Get-ChildItem -LiteralPath $env:BLOCK_DIR -File | ForEach-Object { [System.IO.File]::Open($_.FullName, 'Open', 'ReadWrite', 'None') }`,
    `[Console]::Out.WriteLine("locked $($handles.Count)")`,
    `[Console]::In.ReadLine() | Out-Null`,
    `$handles | ForEach-Object { $_.Dispose() }`,
  ].join("; ");
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, BLOCK_DIR: directory },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (data) => {
      output += String(data);
      if (/locked [1-9]/.test(output)) resolve();
    });
    child.stderr.on("data", (data) => (output += String(data)));
    child.on("exit", () => reject(new Error(`Couldn't lock ${directory}: ${output}`)));
  });
  return async () => {
    if (child.exitCode !== null) return;
    const exited = once(child, "exit");
    child.stdin.end("\n");
    await exited;
  };
}
