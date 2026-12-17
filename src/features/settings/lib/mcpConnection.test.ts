import { convertSchemaToJsonSchema, parseWithStandardSchema } from "@tanstack/ai";
import { Client, SdkErrorCode, SdkHttpError, type Transport } from "@modelcontextprotocol/client";
import type { CallToolResult, ListToolsResult, ServerCapabilities, Tool } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer, Server } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ElicitationResult } from "@/shared/types/elicitation";
import { flattenToolSchema, MCPClient } from "./mcp";
import { mcpToolName } from "./mcpToolNames";
import { createScriptToolbox } from "@/features/tools/lib/scriptTools";
import { assistant, calls, testClient } from "@/shared/lib/test-support/ai";
import { chatSession } from "@/shared/lib/test-support/chatSession";

const transportFactory = vi.hoisted(() => ({ create: undefined as (() => Transport) | undefined }));
vi.mock("@modelcontextprotocol/client", async (original) => ({
  ...(await original<typeof import("@modelcontextprotocol/client")>()),
  StreamableHTTPClientTransport: class {
    constructor() {
      return transportFactory.create!();
    }
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const tool = (name: string, ui?: Record<string, unknown>): Tool => ({
  name,
  inputSchema: { type: "object" },
  ...(ui ? { _meta: { ui } } : {}),
});
const result: CallToolResult = { content: [{ type: "text", text: "done" }] };
const list = vi.fn<(cursor?: string) => Promise<ListToolsResult>>();
const call = vi.fn<(name: string) => Promise<CallToolResult>>();
const read = vi.fn<(...args: Parameters<Client["readResource"]>) => ReturnType<Client["readResource"]>>();
let capabilities: ServerCapabilities;
let provider: MCPClient;
let server: Server;
const servers: Server[] = [];

beforeEach(() => {
  capabilities = { tools: { listChanged: true }, resources: {} };
  list.mockReset().mockResolvedValue({ tools: [tool("run")] });
  call.mockReset().mockResolvedValue(result);
  read.mockReset().mockResolvedValue({ contents: [] });
  // Exercise the actual SDK handshake, request routing, cancellation and schemas;
  // only replace HTTP with the SDK's in-memory transport.
  transportFactory.create = () => {
    server = new Server({ name: "fixture", version: "1" }, { capabilities, supportedProtocolVersions: ["2025-11-25"] });
    servers.push(server);
    if (capabilities.tools) {
      server.setRequestHandler("tools/list", (request) => list(request.params?.cursor));
      server.setRequestHandler("tools/call", (request) => call(request.params.name));
    }
    if (capabilities.resources) server.setRequestHandler("resources/read", (request) => read(request.params));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    void server.connect(serverTransport);
    return clientTransport;
  };
  vi.spyOn(console, "warn").mockImplementation(() => {});
  provider = new MCPClient("test", "https://example.test/mcp", "Test", "Test");
});
afterEach(async () => {
  await provider.disconnect();
  await Promise.all(servers.splice(0).map((value) => value.close()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("MCP discovery and call ownership with the real SDK", () => {
  it.each([
    { scenario: "expired session", sessionId: "stale-session" },
    { scenario: "expired read-only search session", sessionId: "stale-session", retry: "unchanged" },
    { scenario: "a changed app resource after reconnect", sessionId: "stale-session", retry: "changed UI" },
    { scenario: "a colliding tool name after reconnect", sessionId: "stale-session", retry: "name collision" },
    { scenario: "expired session during tool-list refresh", sessionId: "stale-session", refresh: true },
    { scenario: "404 without a session", sessionId: undefined },
    { scenario: "missing endpoint on reconnect", sessionId: "stale-session", reconnectFailure: "handshake" },
    { scenario: "failed tool discovery on reconnect", sessionId: "stale-session", reconnectFailure: "discovery" },
    { scenario: "slow failing reconnect", sessionId: "stale-session", reconnectFailure: "delayed" },
  ])("handles $scenario", async ({ sessionId, reconnectFailure, refresh, retry }) => {
    const readOnly = { readOnlyHint: true };
    const searchName = retry === "name collision" ? mcpToolName("test", "other") : "search";
    const initialUi =
      retry === "changed UI" ? { resourceUri: "ui://previous", defaultDisplayMode: "inline" } : undefined;
    if (retry) list.mockResolvedValue({ tools: [{ ...tool(searchName, initialUi), annotations: readOnly }] });
    const create = transportFactory.create!;
    let initialTransport!: Transport;
    const notFound = (text: string) =>
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, `Error POSTing to endpoint: ${text}`, {
        status: 404,
        statusText: "Not Found",
        text,
      });
    transportFactory.create = () => {
      const transport = create();
      if (servers.length === 1) {
        initialTransport = transport;
        const send = transport.send.bind(transport);
        vi.spyOn(transport, "send").mockImplementation((message, options) => {
          if (
            "method" in message &&
            message.method === (refresh ? "tools/list" : "tools/call") &&
            (!refresh || list.mock.calls.length > 0)
          )
            return Promise.reject(notFound(sessionId ? "session not found" : "endpoint not found"));
          return send(message, options);
        });
      } else if (reconnectFailure === "handshake") {
        vi.spyOn(transport, "send").mockRejectedValue(notFound("endpoint not found"));
      }
      return transport;
    };

    const disconnected = vi.fn();
    provider.onDisconnected = disconnected;
    await provider.connect();
    const previousTool = provider.tools[0];
    if (reconnectFailure === "discovery") list.mockRejectedValueOnce(new Error("tool discovery failed"));
    Object.defineProperty(initialTransport, "sessionId", { value: sessionId });
    if (retry === "name collision") {
      list.mockResolvedValue({
        tools: [tool(searchName), { ...tool("other"), annotations: readOnly }],
      });

      await expect(previousTool.execute!({ query: "example" })).rejects.toThrow("session not found");
      expect(servers).toHaveLength(2);
      expect(call).not.toHaveBeenCalled();
      return;
    }
    if (retry) {
      const emitCustomEvent = vi.fn();
      const resource = { uri: "ui://current", mimeType: "text/html;profile=mcp-app", text: "<p>Current</p>" };
      if (retry === "changed UI") {
        list.mockResolvedValue({
          tools: [
            {
              ...tool(searchName, { resourceUri: resource.uri, defaultDisplayMode: "fullscreen" }),
              annotations: readOnly,
            },
          ],
        });
        read.mockResolvedValue({ contents: [resource] });
      }

      await expect(
        previousTool.execute!({ query: "example" }, { context: undefined, emitCustomEvent }),
      ).resolves.toEqual([{ type: "text", content: "done" }]);
      expect(servers).toHaveLength(2);
      expect(call).toHaveBeenCalledExactlyOnceWith(searchName);
      if (retry === "changed UI") {
        expect(read).toHaveBeenCalledExactlyOnceWith({ uri: resource.uri });
        expect(emitCustomEvent).toHaveBeenCalledExactlyOnceWith(
          "ui-resource",
          expect.objectContaining({ resource, meta: expect.objectContaining({ appDisplayMode: "fullscreen" }) }),
        );
      }
      return;
    }
    if (reconnectFailure === "delayed") {
      const discovery = deferred<void>();
      list.mockImplementationOnce(async () => {
        await discovery.promise;
        throw new Error("tool discovery failed");
      });
      const failed = vi.fn();
      const execution = Promise.resolve(provider.tools[0].execute!({})).catch(failed);
      try {
        await expect.poll(() => list.mock.calls.length).toBe(2);
        expect(failed).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ message: expect.stringContaining("session not found") }),
        );
        expect(call).not.toHaveBeenCalled();
      } finally {
        discovery.resolve();
        await execution;
      }
    } else if (refresh) {
      const reportError = vi.spyOn(console, "error").mockImplementation(() => {});
      await server.sendToolListChanged();
      await expect.poll(() => reportError.mock.calls.length).toBe(1);
      expect(reportError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: expect.stringContaining("session not found") }),
      );
    } else {
      await expect(provider.tools[0].execute!({})).rejects.toThrow(
        sessionId ? "session not found" : "endpoint not found",
      );
    }
    expect(call).not.toHaveBeenCalled();
    if (reconnectFailure) {
      await expect.poll(() => disconnected.mock.calls.length).toBe(1);
      expect(provider.isConnected()).toBe(false);
    } else if (sessionId) {
      await expect.poll(() => Boolean(provider.tools[0] && provider.tools[0] !== previousTool)).toBe(true);
      await provider.tools[0].execute!({});
      expect(call).toHaveBeenCalledExactlyOnceWith("run");
    }
    expect(servers).toHaveLength(sessionId ? 2 : 1);
  });

  it("preserves unresolved input references", async () => {
    const inputSchema = {
      type: "object" as const,
      properties: { value: { $ref: "#/$defs/DataExpressionValue" }, query: { type: "string" } },
      anyOf: [{ required: ["value"] }, { required: ["query"] }],
    };
    const externalSchema = {
      type: "object" as const,
      properties: { value: { $ref: "https://example.test/schema.json" } },
    };
    list.mockResolvedValue({
      tools: [
        { name: "unresolved", inputSchema },
        { name: "external", inputSchema: externalSchema },
        { name: "valid", inputSchema: { ...inputSchema, $defs: { DataExpressionValue: { type: "string" } } } },
        { name: "unsupported", inputSchema: { type: "object", not: { type: "string" } } },
      ],
    });

    await provider.connect();

    const names = ["unresolved", "external", "valid"].map((name) => mcpToolName("test", name));
    expect(provider.isConnected()).toBe(true);
    expect(provider.tools.map((tool) => tool.name)).toEqual(names);
    const tools = provider.tools;
    const advertised = { ...flattenToolSchema(inputSchema), required: [] };
    expect(convertSchemaToJsonSchema(tools[0].inputSchema)).toEqual(advertised);
    expect(convertSchemaToJsonSchema(tools[1].inputSchema)).toEqual({ ...externalSchema, required: [] });
    expect(provider.toolDefinitions.get("unresolved")!.inputSchema).toEqual(inputSchema);
    expect(parseWithStandardSchema(tools[2].inputSchema, { value: "example" })).toEqual({ value: "example" });
    expect(() => parseWithStandardSchema(tools[2].inputSchema, { value: 42 })).toThrow("Validation failed");
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      'Skipping MCP tool "unsupported" from provider "test": failed to convert input schema',
      expect.objectContaining({ message: expect.stringContaining("not is not supported") }),
    );

    const args = { value: { expression: "42" } };
    server.setRequestHandler("tools/call", (request) => {
      expect(request.params.arguments).toEqual(args);
      return call(request.params.name);
    });
    const complete = vi
      .fn()
      .mockResolvedValueOnce(calls(["unresolved-call", names[0], args]))
      .mockResolvedValueOnce(assistant("Done"));
    const chat = chatSession(testClient(complete), [...tools]);
    try {
      await chat.ai.sendMessage("Run the tool");
      expect(complete.mock.calls[0][0].tools).toContainEqual(
        expect.objectContaining({ name: names[0], inputSchema: advertised }),
      );
    } finally {
      chat.ai.dispose();
    }
    expect(call).toHaveBeenCalledExactlyOnceWith("unresolved");
  });

  it("discovers Modeler-shaped tools with parameter-local definitions", async () => {
    const fixtures = [
      ["addStructureAttribute", "attributeSpec", "DataExpressionValue", false],
      ["addTestCases", "testcases", "DataExpressionValue", true],
      ["modifyTestCases", "modifications", "DataExpressionValue", true],
      ["createDecisionTable", "specification", "DecisionTableConditionSpec", false],
    ] as const;
    const definitions = fixtures.map<Tool>(([name, parameter, definition, array]) => {
      const item = {
        type: "object",
        properties: { value: { $ref: `#/$defs/${definition}` } },
        required: ["value"],
      };
      const $defs: Record<string, Record<string, string>> = {
        [definition]: { $ref: "#/$defs/Text" },
        Text: { type: "string" },
      };
      return {
        name,
        inputSchema: {
          type: "object" as const,
          required: [parameter],
          properties: array
            ? { [parameter]: { type: "array", items: item, $defs } }
            : { [parameter]: { ...item, $defs } },
        },
      };
    });
    list.mockResolvedValue({ tools: definitions });

    await provider.connect();

    expect(provider.tools.map((tool) => tool.name)).toEqual(fixtures.map(([name]) => mcpToolName("test", name)));
    for (const [index, { name, inputSchema }] of definitions.entries()) {
      const raw: Record<string, unknown> = provider.toolDefinitions.get(name)!.inputSchema;
      expect(raw).toEqual(inputSchema);
      expect(() => z.fromJSONSchema(raw)).toThrow("Reference not found: #/$defs/");
      expect(convertSchemaToJsonSchema(provider.tools[index].inputSchema)).toEqual(inputSchema);
    }
    expect(console.warn).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it("preserves unwrapped app output from a legacy server's named Zod object schema", async () => {
    const fixture = new McpServer(
      { name: "fixture", version: "1" },
      { capabilities: { resources: {} }, supportedProtocolVersions: ["2025-11-25"] },
    );
    fixture.registerTool(
      "app",
      {
        inputSchema: z.object({}),
        outputSchema: z.object({ count: z.int() }).meta({ id: "app_output_schema" }),
        _meta: { ui: { resourceUri: "ui://app" } },
      },
      async () => ({ ...result, structuredContent: { count: 2 } }),
    );
    fixture.server.setRequestHandler("resources/read", () => ({
      contents: [{ uri: "ui://app", mimeType: "text/html;profile=mcp-app", text: "<p>Widget</p>" }],
    }));
    transportFactory.create = () => {
      servers.push(fixture.server);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      void fixture.connect(serverTransport);
      return clientTransport;
    };
    await provider.connect();
    expect(provider.toolDefinitions.get("app")?.outputSchema?.type).toBe("object");
    const emitCustomEvent = vi.fn();
    expect(await provider.tools[0].execute({}, { context: {}, emitCustomEvent })).toEqual([
      { type: "text", content: "done" },
    ]);
    expect(emitCustomEvent).toHaveBeenCalledWith(
      "ui-resource",
      expect.objectContaining({
        meta: expect.objectContaining({ mcpResult: { ...result, structuredContent: { count: 2 } } }),
      }),
    );
  });

  it("validates nested tool arguments before sending them", async () => {
    list.mockResolvedValue({
      tools: [
        {
          name: "search",
          inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
        },
      ],
    });
    await provider.connect();
    const setError = vi.fn();
    const signal = new AbortController().signal;
    const tools = createScriptToolbox({ scriptTools: provider.tools, interruptible: true, setError }, signal);
    const name = mcpToolName("test", "search");
    const args = { query: "public records" };
    await expect(tools.call(name, { query: 2 })).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
    call.mockResolvedValueOnce({ content: [{ type: "text", text: "Source unavailable" }], isError: true });
    await expect(tools.call(name, args)).rejects.toThrow("Source unavailable");
    expect(setError).not.toHaveBeenCalled();
    expect(await tools.call(name, args)).toBe("done");
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each(["{ incomplete", '["draft-123"]', "123"])(
    "preserves MCP text that is not a complete JSON object (%s)",
    async (text) => {
      call.mockResolvedValue({ content: [{ type: "text", text }] });
      await provider.connect();
      const tools = createScriptToolbox({ scriptTools: provider.tools }, new AbortController().signal);

      await expect(tools.call(mcpToolName("test", "run"), {})).resolves.toBe(text);
    },
  );

  it("preserves task-required calls and reads their completed payload", async () => {
    capabilities = { tools: {}, tasks: { requests: { tools: { call: {} } } } };
    list.mockResolvedValue({ tools: [{ ...tool("run"), execution: { taskSupport: "required" } }] });
    await provider.connect();
    const task = {
      taskId: "research-task",
      status: "working",
      pollInterval: 0,
      ttl: 60_000,
      createdAt: new Date().toISOString(),
      lastUpdatedAt: new Date().toISOString(),
    };
    server.setRequestHandler("tools/call", async (request) => {
      expect(request.params.task).toEqual({});
      return { ...result, task };
    });
    const methods: string[] = [];
    server.fallbackRequestHandler = async (request) => {
      methods.push(request.method);
      if (request.method === "tasks/get") return { ...task, status: "completed" };
      if (request.method === "tasks/result") return result;
      throw new Error(`Unexpected method: ${request.method}`);
    };
    expect(await provider.tools[0].execute({}, { context: undefined, emitCustomEvent() {} })).toEqual([
      { type: "text", content: "done" },
    ]);
    expect(methods).toEqual(["tasks/get", "tasks/result"]);
  });

  it("requests unique progress tokens and routes concurrent updates only to their calls", async () => {
    await provider.connect();
    const pending = [deferred<CallToolResult>(), deferred<CallToolResult>()];
    const tokens: (string | number)[] = [];
    server.setRequestHandler("tools/call", async (request) => {
      const index = Number(request.params.arguments?.index);
      tokens[index] = request.params._meta!.progressToken!;
      await server.notification({
        method: "notifications/progress",
        params: { progressToken: tokens[index], progress: 1, message: `Searching ${index}` },
      });
      return pending[index].promise;
    });
    const updates = [vi.fn(), vi.fn()];
    const executions = updates.map((setMeta, index) =>
      provider.tools[0].execute({ index }, { context: { setMeta }, emitCustomEvent() {} }),
    );
    await expect.poll(() => updates.map((value) => value.mock.calls.length)).toEqual([1, 1]);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(updates[0]).toHaveBeenLastCalledWith({ mcpProgress: { progress: 1, message: "Searching 0" } });
    await server.notification({
      method: "notifications/progress",
      params: { progressToken: tokens[1], progress: 2, total: 4, message: "Reading sources" },
    });
    await expect.poll(() => updates[1].mock.calls.length).toBe(2);
    expect(updates[1]).toHaveBeenLastCalledWith({ mcpProgress: { progress: 2, total: 4, message: "Reading sources" } });
    expect(updates[0]).toHaveBeenCalledOnce();
    pending[0].resolve(result);
    await executions[0];
    await server.notification({
      method: "notifications/progress",
      params: { progressToken: tokens[0], progress: 3, message: "Too late" },
    });
    expect(updates[0]).toHaveBeenCalledOnce();
    pending[1].resolve(result);
    await executions[1];
  });

  it("allows research beyond the SDK's default minute and cancels without accepting later progress", async () => {
    await provider.connect();
    vi.useFakeTimers();
    const pending = deferred<CallToolResult>();
    let token!: string | number;
    server.setRequestHandler("tools/call", async (request) => {
      token = request.params._meta!.progressToken!;
      return pending.promise;
    });
    const controller = new AbortController();
    const setMeta = vi.fn();
    const execution = provider.tools[0].execute(
      {},
      { context: { signal: controller.signal, setMeta }, emitCustomEvent() {} },
    );
    const settled = vi.fn();
    void Promise.resolve(execution).then(settled, settled);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(settled).not.toHaveBeenCalled();
    await server.notification({
      method: "notifications/progress",
      params: { progressToken: token, progress: 1, message: "Still researching" },
    });
    expect(setMeta).toHaveBeenCalledOnce();
    controller.abort();
    await expect(execution).rejects.toThrow();
    await server.notification({
      method: "notifications/progress",
      params: { progressToken: token, progress: 2, message: "Too late" },
    });
    expect(setMeta).toHaveBeenCalledOnce();
    pending.resolve(result);
  });

  it("discovers every page, filters app-only tools and emits native UI resources with their HTML", async () => {
    list.mockImplementation(async (cursor) =>
      cursor === undefined
        ? {
            tools: [
              tool("app", {
                resourceUri: "ui://app",
                defaultDisplayMode: "fullscreen",
                availableDisplayModes: ["fullscreen"],
              }),
            ],
            nextCursor: "page-2",
          }
        : { tools: [tool("hidden", { visibility: ["app"] }), tool("plain")] },
    );
    call.mockResolvedValue({ ...result, structuredContent: { count: 2 } });
    const resource = {
      uri: "ui://app",
      mimeType: "text/html;profile=mcp-app",
      text: "<p>Widget</p>",
      _meta: { ui: { csp: { connectDomains: ["https://example.test"] }, permissions: { microphone: {} } } },
    };
    read.mockResolvedValue({ contents: [resource] });
    await provider.connect();
    expect(list.mock.calls.slice(0, 2)).toEqual([[undefined], ["page-2"]]);
    expect(provider.tools.map((value) => value.name)).toEqual([
      mcpToolName("test", "app"),
      mcpToolName("test", "plain"),
    ]);
    expect(provider.tools.some((value) => value.lazy)).toBe(false);
    const setMeta = vi.fn();
    const emitCustomEvent = vi.fn();
    await provider.tools[0].execute({}, { context: { setMeta }, toolCallId: "call", emitCustomEvent });
    expect(setMeta).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
    expect(emitCustomEvent).toHaveBeenCalledWith("ui-resource", {
      resource: { uri: resource.uri, mimeType: resource.mimeType, text: resource.text },
      toolCallId: "call",
      serverId: "test",
      toolName: "app",
      meta: {
        ...resource._meta,
        mcpResult: { ...result, structuredContent: { count: 2 } },
        appDisplayMode: "fullscreen",
      },
    });
  });

  it("keeps tool output when the UI resource cannot be read", async () => {
    list.mockResolvedValue({ tools: [tool("app", { resourceUri: "ui://app" })] });
    read.mockRejectedValue(new Error("Resource expired"));
    await provider.connect();
    const emitCustomEvent = vi.fn();
    expect(await provider.tools[0].execute({}, { context: undefined, emitCustomEvent })).toEqual([
      { type: "text", content: "done" },
    ]);
    expect(emitCustomEvent).not.toHaveBeenCalled();
  });

  it("connects a resource-only server without asking it for tools", async () => {
    capabilities = { resources: {} };
    await provider.connect();
    expect(list).not.toHaveBeenCalled();
    expect(provider.tools).toEqual([]);
    expect(provider.isConnected()).toBe(true);
  });

  it("marks returned tool errors while preserving the full widget result", async () => {
    list.mockResolvedValue({ tools: [tool("app", { resourceUri: "ui://app" })] });
    const failed = { ...result, isError: true, _meta: { detail: "widget-only" } };
    call.mockResolvedValue(failed);
    await provider.connect();
    const setError = vi.fn();
    const setMeta = vi.fn();
    read.mockResolvedValue({
      contents: [{ uri: "ui://app", mimeType: "text/html;profile=mcp-app", text: "<p>Error</p>" }],
    });
    const emitCustomEvent = vi.fn();
    expect(await provider.tools[0].execute({}, { context: { setError, setMeta }, emitCustomEvent })).toEqual([
      { type: "text", content: "done" },
    ]);
    expect(setError).toHaveBeenCalledWith({ code: "MCP_TOOL_ERROR", message: "done" });
    expect(setMeta).not.toHaveBeenCalled();
    expect(emitCustomEvent).toHaveBeenCalledWith(
      "ui-resource",
      expect.objectContaining({ meta: expect.objectContaining({ mcpResult: failed }) }),
    );
  });

  it("coalesces notifications during initial discovery and never publishes the invalidated scan", async () => {
    const old = deferred<ListToolsResult>();
    const latest = deferred<ListToolsResult>();
    list.mockReturnValueOnce(old.promise).mockReturnValue(latest.promise);
    const changed = vi.fn();
    provider.onToolsChanged = changed;
    let connected = false;
    const connecting = provider.connect().then(() => {
      connected = true;
    });
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    await server.sendToolListChanged();
    await server.sendToolListChanged();
    old.resolve({ tools: [tool("obsolete")] });
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(list.mock.calls.slice(0, 2)).toEqual([[undefined], [undefined]]);
    expect(provider.tools).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
    expect(connected).toBe(false);
    latest.resolve({ tools: [tool("latest")] });
    await connecting;
    expect(provider.tools[0].name).toBe(mcpToolName("test", "latest"));
    expect(changed).toHaveBeenCalledOnce();
  });

  it("fails and closes incomplete discovery, then retries with a clean connection", async () => {
    list
      .mockResolvedValueOnce({ tools: [tool("partial")], nextCursor: "next" })
      .mockRejectedValueOnce(new Error("second page failed"));
    await expect(provider.connect()).rejects.toThrow("second page failed");
    expect(provider.isConnected()).toBe(false);
    expect(provider.tools).toEqual([]);
    await provider.connect();
    expect(provider.tools[0].name).toBe(mcpToolName("test", "run"));
    expect(servers).toHaveLength(2);
  });

  it("rejects runaway pagination instead of looping or publishing partial tools", async () => {
    // The SDK stops on a repeated cursor; ever-changing cursors hit its listMaxPages cap.
    let page = 0;
    list.mockImplementation(async () => ({ tools: [tool(`partial-${page}`)], nextCursor: `page-${++page}` }));
    await expect(provider.connect()).rejects.toThrow(/pages|pagination/i);
    expect(list.mock.calls.length).toBeGreaterThan(1);
    expect(provider.tools).toEqual([]);
    expect(provider.isConnected()).toBe(false);
  });

  it("does not let discovery from a disconnected client overwrite its replacement", async () => {
    const old = deferred<ListToolsResult>();
    list.mockReturnValueOnce(old.promise);
    const connecting = provider.connect();
    const rejected = expect(connecting).rejects.toThrow();
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    await provider.disconnect();
    await provider.connect();
    old.resolve({ tools: [tool("stale")] });
    await rejected;
    expect(provider.tools[0].name).toBe(mcpToolName("test", "run"));
    expect(provider.isConnected()).toBe(true);
  });

  it("rejects tool functions captured before a reconnect", async () => {
    await provider.connect();
    const previous = provider.tools[0];
    await provider.disconnect();
    await provider.connect();
    await expect(previous.execute({})).rejects.toThrow("connection changed");
    expect(call).not.toHaveBeenCalled();
    await provider.tools[0].execute({});
    expect(call).toHaveBeenCalledOnce();
  });

  it("preserves a pending elicitation's owner when another tool starts and rejects ambiguous new requests", async () => {
    await provider.connect();
    const firstResult = deferred<CallToolResult>();
    const secondResult = deferred<CallToolResult>();
    call.mockReturnValueOnce(firstResult.promise).mockReturnValueOnce(secondResult.promise);
    const response = deferred<ElicitationResult>();
    const firstElicit = vi.fn(() => response.promise);
    const secondElicit = vi.fn(async (): Promise<ElicitationResult> => ({ action: "cancel" }));
    const complete = vi.fn(() => response.resolve({ action: "accept" }));
    const first = provider.tools[0].execute(
      {},
      { context: { elicit: firstElicit, onElicitationComplete: complete }, emitCustomEvent() {} },
    );
    const elicitation = server.elicitInput({
      mode: "url",
      message: "Sign in",
      url: "https://example.test/auth",
      elicitationId: "first",
    });
    await vi.waitFor(() => expect(firstElicit).toHaveBeenCalledOnce());
    const second = provider.tools[0].execute({}, { context: { elicit: secondElicit }, emitCustomEvent() {} });
    await expect(
      server.elicitInput({ message: "Ambiguous", requestedSchema: { type: "object", properties: {} } }),
    ).rejects.toThrow("single active tool context");
    expect(secondElicit).not.toHaveBeenCalled();
    await server.notification({ method: "notifications/elicitation/complete", params: { elicitationId: "first" } });
    expect(await elicitation).toEqual({ action: "accept" });
    expect(complete).toHaveBeenCalledWith("first");
    firstResult.resolve(result);
    await first;
    await server.elicitInput({ message: "Second only", requestedSchema: { type: "object", properties: {} } });
    expect(secondElicit).toHaveBeenCalledOnce();
    secondResult.resolve(result);
    await second;
    await expect(
      server.elicitInput({ message: "No owner", requestedSchema: { type: "object", properties: {} } }),
    ).rejects.toThrow("single active tool context");
  });

  it("keeps later forms behind the visible form when a queued request is cancelled", async () => {
    await provider.connect();
    const pending = deferred<CallToolResult>();
    call.mockReturnValue(pending.promise);
    const response = deferred<ElicitationResult>();
    const elicit = vi.fn().mockReturnValueOnce(response.promise).mockResolvedValue({ action: "decline" });
    const execution = provider.tools[0].execute({}, { context: { elicit }, emitCustomEvent() {} });
    const form = (message: string) => ({ message, requestedSchema: { type: "object" as const, properties: {} } });
    const first = server.elicitInput(form("First"));
    await vi.waitFor(() => expect(elicit).toHaveBeenCalledOnce());
    const controller = new AbortController();
    const second = server.elicitInput(form("Cancelled"), { signal: controller.signal });
    const cancelled = expect(second).rejects.toThrow();
    // Let the real SDK dispatch this request into the display queue before cancelling it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await cancelled;
    const third = server.elicitInput(form("Third"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      expect(elicit).toHaveBeenCalledOnce();
    } finally {
      response.resolve({ action: "decline" });
      await Promise.all([first, third]);
      pending.resolve(result);
      await execution;
    }
    expect(elicit.mock.calls.map(([request]) => request.message)).toEqual(["First", "Third"]);
  });

  it("closes unanswered forms when their tool finishes and releases the queue for the next call", async () => {
    await provider.connect();
    const pending = deferred<CallToolResult>();
    call.mockReturnValueOnce(pending.promise);
    const response = deferred<ElicitationResult>();
    let signal!: AbortSignal;
    const elicit = vi.fn((_request, options) => {
      signal = options.signal;
      return response.promise;
    });
    const execution = provider.tools[0].execute({}, { context: { elicit }, emitCustomEvent() {} });
    const request = server.elicitInput({ message: "First", requestedSchema: { type: "object", properties: {} } });
    const settled = request.then(
      () => "answered",
      () => "cancelled",
    );
    await vi.waitFor(() => expect(elicit).toHaveBeenCalledOnce());
    pending.resolve(result);
    await execution;
    try {
      expect(signal.aborted).toBe(true);
      expect(await settled).toBe("cancelled");
      const next = deferred<CallToolResult>();
      call.mockReturnValueOnce(next.promise);
      const nextElicit = vi.fn().mockResolvedValue({ action: "decline" });
      const nextExecution = provider.tools[0].execute({}, { context: { elicit: nextElicit }, emitCustomEvent() {} });
      await server.elicitInput({ message: "Next", requestedSchema: { type: "object", properties: {} } });
      expect(nextElicit).toHaveBeenCalledOnce();
      next.resolve(result);
      await nextExecution;
    } finally {
      response.resolve({ action: "accept" });
      await settled;
    }
  });

  it("cancels resource-link hydration along with its tool run", async () => {
    await provider.connect();
    call.mockResolvedValue({ content: [{ type: "resource_link", name: "file", uri: "files://result" }] });
    const pending = deferred<Awaited<ReturnType<Client["readResource"]>>>();
    read.mockReturnValue(pending.promise);
    const controller = new AbortController();
    const running = provider.tools[0].execute({}, { context: { signal: controller.signal }, emitCustomEvent() {} });
    const rejected = expect(running).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    controller.abort();
    await rejected;
    pending.resolve({ contents: [{ uri: "files://result", text: "too late" }] });
  });
});
