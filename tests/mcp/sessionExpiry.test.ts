import { afterEach, beforeEach, expect, it } from "vitest";
import { MCPClient } from "@/features/settings/lib/mcp";
import { mcpToolName } from "@/features/settings/lib/mcpToolNames";
import { startExpiringServer } from "./expiringServer.ts";

let server: Awaited<ReturnType<typeof startExpiringServer>>;
let client: MCPClient;

beforeEach(async () => {
  server = await startExpiringServer(500);
  client = new MCPClient("counter", server.url, "Counter", "Expiring MCP sessions");
  await client.connect();
});

afterEach(async () => {
  await client?.disconnect();
  await server?.close();
});

function capture(name: string) {
  const tool = client.tools.find((entry) => entry.name === mcpToolName(client.id, name));
  if (!tool) throw new Error(`Missing tool ${name}`);
  return () => tool.execute({});
}

const value = (count: number) => [{ type: "text", content: String(count) }];

it("recovers parallel reads and reuses captured tools after the server expires an idle session", async () => {
  const read = capture("read_counter");
  const increment = capture("increment");
  await expect(increment()).resolves.toEqual(value(1));
  await expect.poll(() => server.stats.expired, { timeout: 3000 }).toBe(1);

  await expect(Promise.all([read(), read()])).resolves.toEqual([value(1), value(1)]);
  await expect(read()).resolves.toEqual(value(1));
  expect(server.stats.initialized).toBe(2);
  expect(server.stats.rejected).toBeGreaterThanOrEqual(1);
  expect(server.stats.reads).toBe(3);
  expect(server.stats.writes).toBe(1);

  await expect.poll(() => server.stats.expired, { timeout: 3000 }).toBe(2);
  await expect(read()).resolves.toEqual(value(1));
  expect(server.stats.initialized).toBe(3);
  expect(server.stats.reads).toBe(4);
});

it("returns the expired write error, recovers in the background, and accepts a new write", async () => {
  const read = capture("read_counter");
  const increment = capture("increment");
  await expect(read()).resolves.toEqual(value(0));
  await expect.poll(() => server.stats.expired, { timeout: 3000 }).toBe(1);

  await expect(increment()).rejects.toThrow("Error POSTing to endpoint: session not found");
  await expect.poll(() => server.stats.initialized).toBe(2);
  await expect(read()).resolves.toEqual(value(0));
  await expect(increment()).resolves.toEqual(value(1));
  await expect(read()).resolves.toEqual(value(1));
  expect(server.stats).toEqual({ initialized: 2, expired: 1, rejected: 1, reads: 3, writes: 1 });
});
