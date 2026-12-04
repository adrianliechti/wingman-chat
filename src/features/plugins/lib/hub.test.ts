import JSZip from "jszip";
import { afterEach, expect, it, vi } from "vitest";
import { downloadHubPlugin } from "./hub";

afterEach(() => vi.unstubAllGlobals());

async function download(server: Record<string, unknown>) {
  const zip = new JSZip();
  zip.file(
    "mcp.json",
    JSON.stringify({ mcpServers: { research: { type: "http", url: "https://example.test/mcp", ...server } } }),
  );
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(bytes)));
  return downloadHubPlugin("https://hub.example.test", { id: "test", source: "test" });
}

it.each([
  { approval: { mode: "none" } },
  { approval: { mode: "individual" } },
  { approval: { mode: "delegated" } },
  { needsApproval: true },
])("ignores old plugin approval settings: %j", async (settings) => {
  const result = await download(settings);
  expect(result.mcpServers).toEqual([{ name: "research", type: "http", url: "https://example.test/mcp" }]);
});
