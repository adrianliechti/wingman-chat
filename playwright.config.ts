/// <reference types="node" />
import os from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const port = 4175;
// A real OneDrive backend (see tests/browser/helpers/backup-server.ts) is much slower than the in-memory one.
const live = Boolean(process.env.BACKUP_LIVE_URL);

export default defineConfig({
  testDir: "./tests/browser",
  fullyParallel: false,
  workers: 1,
  timeout: live ? 900_000 : 240_000,
  // Keep traces outside Vite's watched repository tree; writing a trace while
  // the dev server is active can otherwise trigger a full-page reload.
  outputDir: path.join(os.tmpdir(), "wingman-playwright-results"),
  expect: { timeout: live ? 600_000 : 30_000 },
  reporter: "line",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
  },
  webServer: {
    command: `npx vp dev --config tests/browser/vite.config.ts --host 127.0.0.1 --port ${port}`,
    url: `http://127.0.0.1:${port}/tests/browser/fixtures/interpreter.html`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    {
      name: "webkit-interpreter",
      testMatch: "interpreter.spec.ts",
      // These two checks specifically require the OPFS writer missing in Playwright WebKit.
      grepInvert: /production file tools preserve|artifact OPFS round-trip/,
      use: { ...devices["Desktop Safari"] },
    },
    {
      name: "webkit-react-ui",
      testMatch: [
        "react-ui.spec.ts",
        "mobile-views.spec.ts",
        "mcp-lifecycle.spec.ts",
        "canvas-renderer.spec.ts",
        "canvas-media.spec.ts",
        "install-icons.spec.ts",
      ],
      use: { ...devices["Desktop Safari"] },
    },
    { name: "webkit-services", testMatch: "worker-services.spec.ts", use: { ...devices["Desktop Safari"] } },
    { name: "webkit-duckdb", testMatch: "duckdb-lifecycle.spec.ts", use: { ...devices["Desktop Safari"] } },
  ],
});
