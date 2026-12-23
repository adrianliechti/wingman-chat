import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test as base } from "@playwright/test";

// Exercise production OneDrive routes with an isolated in-memory Graph service.
// BACKUP_LIVE_URL instead targets a real OneDrive proxy that serves a single account.
const liveServer = process.env.BACKUP_LIVE_URL;

export const test = base.extend<{ liveReset: void }, { backupServer: string }>({
  liveReset: [
    async ({ backupServer, context }, use) => {
      if (liveServer) {
        const headers = { Origin: backupServer };
        // Requests from the previous test's closed pages can still be committing.
        for (let attempt = 1; ; attempt++) {
          const keystore = await fetch(`${backupServer}/api/v1/store/keystore`, { headers });
          const etag = keystore.headers.get("ETag");
          const response = await fetch(`${backupServer}/api/v1/store`, {
            method: "DELETE",
            headers: {
              ...headers,
              "X-Confirm-Backup-Reset": "true",
              ...(etag ? { "If-Match": etag } : { "If-None-Match": "*" }),
            },
          });
          if (response.ok) break;
          if (response.status !== 409 || attempt === 5) throw new Error(`Live reset failed: ${response.status}`);
          await new Promise((resolve) => setTimeout(resolve, 5_000));
        }
      }
      await use();
      // Slower live requests can still be in flight when the test ends.
      if (liveServer) await context.unrouteAll({ behavior: "ignoreErrors" });
    },
    { auto: true },
  ],
  backupServer: [
    // eslint-disable-next-line no-empty-pattern -- Playwright requires fixture arguments to use object destructuring.
    async ({}, use) => {
      if (liveServer) return use(liveServer);
      const directory = await mkdtemp(path.join(os.tmpdir(), "wingman-backup-e2e-"));
      let child: ReturnType<typeof spawn> | undefined;
      try {
        const binary = path.join(directory, process.platform === "win32" ? "wingman.exe" : "wingman");
        await promisify(execFile)("go", ["build", "-o", binary, "./tests/browser/testserver"], { timeout: 120_000 });
        const reservation = createServer();
        reservation.listen(0, "127.0.0.1");
        await once(reservation, "listening");
        const address = reservation.address();
        if (!address || typeof address === "string") throw new Error("Missing test server port");
        await new Promise<void>((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())));
        const url = `http://127.0.0.1:${address.port}`;
        child = spawn(binary, [], {
          cwd: directory,
          env: {
            ...process.env,
            PORT: String(address.port),
            PREFIX: "/api",
            WINGMAN_URL: "http://127.0.0.1:1",
          },
          stdio: "pipe",
        });
        let logs = "";
        child.stdout?.on("data", (data) => {
          logs += String(data);
        });
        child.stderr?.on("data", (data) => {
          logs += String(data);
        });
        child.on("error", (error) => {
          logs += error.message;
        });
        await expect
          .poll(
            async () => {
              if (child?.exitCode !== null) throw new Error(`Backup server exited: ${logs}`);
              return fetch(`${url}/me`, { headers: { "X-Forwarded-User": "health-check" } })
                .then((response) => response.status)
                .catch(() => 0);
            },
            { timeout: 15_000 },
          )
          .toBe(200);
        await use(url);
      } finally {
        if (child && child.exitCode === null) {
          const exited = once(child, "exit");
          child.kill("SIGKILL");
          await exited;
        }
        await rm(directory, { recursive: true, force: true });
      }
    },
    { scope: "worker", timeout: 150_000 },
  ],
});
