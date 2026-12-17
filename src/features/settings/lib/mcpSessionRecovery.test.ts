import type { Tool } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createScriptToolbox } from "@/features/tools/lib/scriptTools";
import { assistant, calls, testClient } from "@/shared/lib/test-support/ai";
import { chatSession } from "@/shared/lib/test-support/chatSession";
import { MCPClient } from "./mcp";

const search: Tool = {
  name: "web_search",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  annotations: { readOnlyHint: true },
};
const args = { query: "first" };
const output = [{ type: "text", content: "done" }];
let provider: MCPClient;
let definition: Tool;
let sessions: number;
let posts: [string | null, string][];
let beforeResponse: (session: string | null, query: string) => Promise<void>;
let beforeDiscovery: () => Promise<void>;
let expiredSessions: Set<string>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  provider = new MCPClient("internet", "https://example.test/mcp", "Internet", "Internet");
  sessions = 0;
  posts = [];
  definition = search;
  expiredSessions = new Set(["1"]);
  beforeResponse = async () => {};
  beforeDiscovery = async () => {};

  // Use the real HTTP transport, including SDK session headers and HTTP error conversion.
  vi.stubGlobal("fetch", async (_url: RequestInfo | URL, init: RequestInit) => {
    if (init.method !== "POST") return new Response(null, { status: 405 });
    if (typeof init.body !== "string") throw new Error("Expected an MCP JSON request");
    const { method, id, params } = JSON.parse(init.body);
    const session = new Headers(init.headers).get("Mcp-Session-Id");
    const reply = (result: unknown, headers?: HeadersInit) =>
      Response.json({ jsonrpc: "2.0", id, result }, { headers });
    switch (method) {
      case "server/discover":
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      case "initialize":
        expect(session).toBeNull();
        return reply(
          { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
          { "Mcp-Session-Id": String(++sessions) },
        );
      case "tools/list":
        await beforeDiscovery();
        return reply({ tools: [definition] });
      case "tools/call":
        posts.push([session, params.arguments.query]);
        await beforeResponse(session, params.arguments.query);
        if (session && expiredSessions.has(session)) return new Response("session not found", { status: 404 });
        return reply({ content: [{ type: "text", text: "done" }] });
      default:
        return new Response(null, { status: 202 });
    }
  });
});

afterEach(async () => {
  await provider.disconnect();
  vi.unstubAllGlobals();
});

it("uses the recovered session for later model steps and a script holding the original tools", async () => {
  await provider.connect();
  const tools = provider.tools;
  const { name } = tools[0];
  const script = createScriptToolbox({ scriptTools: tools }, new AbortController().signal);
  const complete = vi
    .fn()
    .mockResolvedValueOnce(calls(["first-call", name, args]))
    .mockResolvedValueOnce(calls(["second-call", name, { query: "second" }]))
    .mockResolvedValueOnce(assistant("Done"));
  const chat = chatSession(testClient(complete), tools);
  try {
    await chat.ai.sendMessage("Search twice");
    await expect(script.call(name, { query: "third" })).resolves.toBe("done");
    expect(posts).toEqual([
      ["1", "first"],
      ["2", "first"],
      ["2", "second"],
      ["2", "third"],
    ]);
    expect(sessions).toBe(2);
  } finally {
    chat.ai.dispose();
  }
});

it("recovers parallel reads together when one response is still pending at disconnect", async () => {
  await provider.connect();
  const tool = provider.tools[0];
  const secondStarted = deferred();
  const delayed = deferred();
  beforeResponse = async (session, query) => {
    if (session !== "1") return;
    if (query === "first") return secondStarted.promise;
    secondStarted.resolve();
    await delayed.promise;
  };
  try {
    const outputs = await Promise.all([tool.execute(args), tool.execute({ query: "second" })]);
    expect(outputs).toEqual([output, output]);
    expect(sessions).toBe(2);
    expect(posts).toHaveLength(4);
    expect(posts).toEqual(
      expect.arrayContaining([
        ["1", "first"],
        ["1", "second"],
        ["2", "first"],
        ["2", "second"],
      ]),
    );
  } finally {
    delayed.resolve();
  }
});

it("lets a cancelled caller leave recovery while a new invocation waits for discovery", async () => {
  await provider.connect();
  const tool = provider.tools[0];
  const discovery = deferred();
  beforeDiscovery = () => discovery.promise;
  const controller = new AbortController();
  const cancelled = tool.execute(args, { context: { signal: controller.signal }, emitCustomEvent() {} });
  await vi.waitFor(() => expect(sessions).toBe(2));
  const next = tool.execute({ query: "second" });
  try {
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    discovery.resolve();
  }
  await expect(next).resolves.toEqual(output);
  expect(posts).toEqual([
    ["1", "first"],
    ["2", "second"],
  ]);
});

it("propagates failed rediscovery and keeps old tools invalid after a manual reconnect", async () => {
  await provider.connect();
  const tool = provider.tools[0];
  beforeDiscovery = async () => {
    throw new Error("discovery unavailable");
  };
  await expect(tool.execute(args)).rejects.toThrow("discovery unavailable");
  beforeDiscovery = async () => {};
  await provider.connect();
  await expect(tool.execute(args)).rejects.toThrow("discovery unavailable");
  expect(posts).toEqual([["1", "first"]]);
});

it("invalidates captured tools on explicit disconnect during recovery", async () => {
  await provider.connect();
  const tool = provider.tools[0];
  const discovery = deferred();
  beforeDiscovery = () => discovery.promise;
  const rejected = expect(tool.execute(args)).rejects.toThrow("connection changed");
  await vi.waitFor(() => expect(sessions).toBe(2));
  await provider.disconnect();
  discovery.resolve();
  await rejected;
  await provider.connect();
  await expect(tool.execute(args)).rejects.toThrow("connection changed");
  expect(posts).toEqual([["1", "first"]]);
});

it("validates old arguments against the replacement schema before sending them", async () => {
  await provider.connect();
  definition = {
    ...search,
    inputSchema: { type: "object", properties: { page: { type: "number" } }, required: ["page"] },
  };
  const tool = provider.tools[0];
  await expect(tool.execute(args)).rejects.toThrow("Validation failed");
  await expect(tool.execute(args)).rejects.toThrow("Validation failed");
  expect(posts).toEqual([["1", "first"]]);
});

it.each([
  { reason: "writable", changes: { annotations: { readOnlyHint: false } } },
  { reason: "app-only", changes: { _meta: { ui: { visibility: ["app"] } } } },
])("blocks both replay and later captured calls when the new definition is $reason", async ({ changes }) => {
  await provider.connect();
  const tool = provider.tools[0];
  definition = { ...search, ...changes };
  await expect(tool.execute(args)).rejects.toThrow("session not found");
  await expect(tool.execute(args)).rejects.toThrow("tool changed");
  expect(posts).toEqual([["1", "first"]]);
});

it("retries a known Internet read without annotations only once even if the new session expires", async () => {
  definition = { ...search, annotations: undefined };
  expiredSessions.add("2");
  await provider.connect();
  await expect(provider.tools[0].execute(args)).rejects.toThrow("Error POSTing to endpoint: session not found");
  expect(posts).toEqual([
    ["1", "first"],
    ["2", "first"],
  ]);
});

it.each([
  { name: "web_search", annotations: { readOnlyHint: false, idempotentHint: true } },
  { name: "custom_action", annotations: undefined },
])("does not replay a write or unknown Internet tool ($name)", async ({ name, annotations }) => {
  definition = { ...search, name, annotations };
  await provider.connect();
  await expect(provider.tools[0].execute(args)).rejects.toThrow("session not found");
  await vi.waitFor(() => expect(sessions).toBe(2));
  expect(posts).toEqual([["1", "first"]]);
});
