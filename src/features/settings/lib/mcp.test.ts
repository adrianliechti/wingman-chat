import { expect, it, vi } from "vitest";
import type { NativeMCPClient } from "./mcpNativeClient";
import type { Tool as McpTool } from "@modelcontextprotocol/client";
import type { Tool } from "@/shared/types/chat";
import { convertSchemaToJsonSchema } from "@tanstack/ai";
import { z } from "zod";
import { flattenToolSchema, MCPClient } from "./mcp";
import { mcpToolName } from "./mcpToolNames";
import { Globe } from "lucide-react";
import { resolveToolHeader, resolveToolInput, resolveToolOutput } from "@/features/chat/components/toolDisplay";

function toTool(provider: MCPClient, tool: McpTool, client: NativeMCPClient): Tool {
  const boundary = provider as unknown as {
    toTool(tool: McpTool, client: NativeMCPClient, schema: z.ZodType): Tool;
  };
  const inputSchema: Record<string, unknown> = tool.inputSchema;
  return boundary.toTool(tool, client, z.fromJSONSchema(inputSchema));
}

it("presents Internet as a primary feature with readable research input", () => {
  const native = {} as NativeMCPClient;
  const provider = new MCPClient(
    "internet",
    "https://example.test/mcp",
    "Web Search",
    "Access up-to-date information",
    undefined,
    "https://example.test/server-icon",
  );
  expect(provider.icon).toBe(Globe);
  const tool = toTool(
    provider,
    {
      name: "web_research",
      description: "Server hint",
      inputSchema: { type: "object", properties: { instructions: { type: "string" } } },
    },
    native,
  );
  const args = { instructions: "Find recent primary sources.\nCompare their findings." };
  expect(tool.description).toContain("one concise, self-contained question");
  expect(resolveToolHeader(tool, tool.name, JSON.stringify(args), { running: true })).toMatchObject({
    Icon: Globe,
    label: "Researching the web…",
    preview: "Find recent primary sources. Compare their findings.",
  });
  expect(resolveToolHeader(tool, tool.name, JSON.stringify(args), {}).label).toBe("Deep research");
  expect(resolveToolInput(tool, tool.name, JSON.stringify(args))).toEqual([
    { name: "Instructions", code: args.instructions, language: "markdown" },
  ]);
  expect(resolveToolOutput(tool, [{ type: "text", content: "## Findings" }])).toEqual({
    code: "## Findings",
    language: "markdown",
  });
  expect(resolveToolInput(tool, tool.name, JSON.stringify({ ...args, focus: "news" }))[1]).toEqual({
    name: "Focus",
    code: "news",
    language: "text",
  });
});

it("forwards cancellation to the native MCP call and retains stored tool names", async () => {
  const controller = new AbortController();
  const callTool = vi.fn(async (_name, _args, options) => {
    options.signal.throwIfAborted();
    return { content: [] };
  });
  const native = { callTool } as unknown as NativeMCPClient;
  const provider = new MCPClient("test", "https://mcp.example.test", "Test", "Test");
  (provider as unknown as { client: NativeMCPClient }).client = native;
  const tool = toTool(provider, { name: "cancel", inputSchema: { type: "object" } }, native);
  expect(tool.name).toBe(mcpToolName("test", "cancel"));
  controller.abort();
  await expect(
    tool.execute({}, { context: { signal: controller.signal }, emitCustomEvent() {} }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(callTool).toHaveBeenCalledWith(
    "cancel",
    {},
    { signal: expect.any(AbortSignal), timeout: 15 * 60_000, onprogress: expect.any(Function) },
  );
});

it("flattens top-level schema alternatives that model providers reject", () => {
  const search = {
    type: "object",
    properties: { query: { type: "string" }, queries: { type: "array", items: { type: "string" } } },
    anyOf: [{ required: ["query"] }, { required: ["queries"] }],
  };
  expect(flattenToolSchema(search)).toEqual({ type: "object", properties: search.properties });
  expect(
    flattenToolSchema({
      allOf: [
        { properties: { url: { type: "string" } }, required: ["url"] },
        { properties: { depth: { type: "number" } } },
      ],
    }),
  ).toEqual({ type: "object", properties: { url: { type: "string" }, depth: { type: "number" } }, required: ["url"] });
  const converted = convertSchemaToJsonSchema(z.fromJSONSchema(flattenToolSchema(search))) as Record<string, unknown>;
  for (const key of ["anyOf", "oneOf", "allOf"]) expect(converted).not.toHaveProperty(key);
  expect(converted.properties).toHaveProperty("queries");
});
