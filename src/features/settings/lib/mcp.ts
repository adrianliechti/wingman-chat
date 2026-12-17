import { Globe } from "lucide-react";
import { internetToolPresentation } from "@/features/tools/lib/internetPresentation";
import {
  getToolUiResourceUri,
  isToolVisibilityAppOnly,
  isToolVisibilityModelOnly,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import type { McpUiResourceMeta } from "@modelcontextprotocol/ext-apps/app-bridge";
import {
  ProtocolError,
  ProtocolErrorCode,
  StreamableHTTPClientTransport as ClientTransport,
} from "@modelcontextprotocol/client";
import type {
  CallToolRequest,
  CallToolResult,
  ElicitRequest,
  ElicitResult,
  Transport,
  ContentBlock as MCPContentBlock,
  ResourceContents as MCPResourceContents,
  Tool as MCPTool,
} from "@modelcontextprotocol/client";
import { createBrowserMcpClient, type NativeMCPClient } from "./mcpNativeClient";
import { browserMcpTransport } from "./mcpTransport";
import { trace } from "@opentelemetry/api";
import { withAbort, followAbortSignal } from "@/shared/lib/abortSignals";
import { getToolDisplayName } from "@/shared/lib/utils";
import { textToDataUrl } from "@/shared/lib/fileContent";
import { parseWithStandardSchema, type ContentPart, type ToolResultPart, type UIResourcePart } from "@tanstack/ai";
import { mediaDataUrl, mediaFromDataUrl, toolResultContent } from "@/shared/lib/messages";
import { type Tool, type ToolContext, type ToolIcon, type ToolProvider } from "@/shared/types/chat";
import type { ElicitationSchema } from "@/shared/types/elicitation";
import { BrowserOAuthClientProvider, McpAuthRequiredError } from "./mcpAuth";
import { McpAuthorizationPending, mcpAuthFetch } from "./mcpAuthFetch";
import { mcpToolName } from "./mcpToolNames";
import { convertMcpToolSchema } from "./mcpToolSchema";

import {
  buildHostCapabilities,
  toAppToolResult,
  type McpAppData,
  MCP_HOST_INFO as HOST_INFO,
  type McpAppOptions,
  getHtmlContent,
  type AppNotification,
} from "./mcpAppSession";

const MCP_UI_EXTENSION = "io.modelcontextprotocol/ui";
const TOOL_TIMEOUT_MS = 15 * 60_000;

const SESSION_EXPIRED = new DOMException("MCP session expired", "AbortError");
const INTERNET_READS = new Set(["web_search", "web_fetch", "web_research"]);

function findUiResource(uri: string, contents: MCPResourceContents[]): MCPResourceContents | undefined {
  return contents.find(
    (entry) =>
      entry.mimeType === RESOURCE_MIME_TYPE &&
      entry.uri === uri &&
      (("text" in entry && typeof entry.text === "string") || ("blob" in entry && typeof entry.blob === "string")),
  );
}

type McpIcon = { src: string; theme?: "light" | "dark" };
type ActiveToolCall = { context?: ToolContext; controller: AbortController };
function pickIcon(icons?: McpIcon[]): string | undefined {
  return (icons?.find((icon) => icon.theme === "light") ?? icons?.find((icon) => !icon.theme) ?? icons?.[0])?.src;
}

/** Browser authentication and Wingman's MCP tool/storage boundary. */
export class MCPClient implements ToolProvider {
  icon?: ToolIcon;
  instructions?: string;
  tools: Tool[] = [];
  toolDefinitions = new Map<string, MCPTool>();
  onAuthenticating: (() => void) | null = null;
  onAuthComplete: (() => void) | null = null;
  onToolsChanged: (() => void) | null = null;
  onDisconnected: (() => void) | null = null;
  private client: NativeMCPClient | null = null;
  private pendingTransport?: Transport;
  private connectionVersion = 0;
  private connectionAbort?: AbortController;
  private connecting?: Promise<void>;
  // A chat or script keeps its tool functions across automatic session replacements.
  private toolLifetime = new AbortController();
  private recovery?: { promise: Promise<void>; rejectedPosts: Set<Error> };
  private readonly executableTools = new Map<string, { definition: MCPTool; inputSchema: Tool["inputSchema"] }>();
  private readonly authProvider: BrowserOAuthClientProvider;
  private readonly activeToolCalls = new Set<ActiveToolCall>();
  private readonly elicitations = new Map<string, ActiveToolCall>();
  private pendingInput = Promise.resolve();
  private readonly appListeners = new Set<(kind: AppNotification) => void>();
  private discovery?: { client: NativeMCPClient; dirty: boolean; promise: Promise<void> };

  readonly id: string;
  readonly url: string;
  readonly name: string;
  readonly description: string;
  readonly headers?: Record<string, string>;
  readonly pluginId?: string;
  private readonly configIcon?: ToolIcon;

  constructor(
    id: string,
    url: string,
    name: string,
    description: string,
    headers?: Record<string, string>,
    configIcon?: ToolIcon,
    pluginId?: string,
  ) {
    this.id = id;
    this.url = url;
    this.name = name;
    this.description = description;
    this.headers = headers;
    this.configIcon = id === "internet" ? Globe : configIcon;
    this.pluginId = pluginId;
    this.icon = this.configIcon ?? new URL("icon", url.endsWith("/") ? url : `${url}/`).href;
    this.authProvider = new BrowserOAuthClientProvider(id, url);
  }

  armInteractiveAuth(): void {
    this.authProvider.armInteractiveAuth();
  }

  connect(): Promise<void> {
    return this.recovery?.promise ?? this.startConnection();
  }

  private startConnection(notifyOnFailure = false): Promise<void> {
    if (this.connecting) return this.connecting;
    if (this.client) return Promise.resolve();
    const version = ++this.connectionVersion;
    const promise = this.connectInternal(version)
      .catch(async (error: unknown) => {
        if (this.connectionVersion === version) {
          const closing = this.client || notifyOnFailure ? this.endConnection(error) : undefined;
          if (notifyOnFailure) this.onDisconnected?.();
          await closing;
        }
        throw error;
      })
      .finally(() => {
        if (this.connecting === promise) this.connecting = undefined;
      });
    this.connecting = promise;
    return promise;
  }

  private async connectInternal(version: number, allowAuth = true): Promise<void> {
    const assertCurrent = () => {
      if (this.connectionVersion !== version) throw new DOMException("MCP connection cancelled", "AbortError");
    };
    const controller = new AbortController();
    this.connectionAbort = controller;
    const transport = new ClientTransport(new URL(this.url), {
      authProvider: { token: async () => this.authProvider.tokens()?.access_token },
      fetch: mcpAuthFetch(this.authProvider, this.url, {
        mode: () => (this.client ? "inline" : allowAuth ? "defer" : "disabled"),
        signal: controller.signal,
        headers: this.headers,
        authenticating: () => {
          if (this.connectionVersion === version) this.onAuthenticating?.();
        },
        complete: () => {
          if (this.connectionVersion === version) this.onAuthComplete?.();
        },
      }),
      requestInit: this.headers ? { headers: this.headers } : undefined,
    });
    this.pendingTransport = transport;
    let client: NativeMCPClient;
    try {
      client = await createBrowserMcpClient({
        name: HOST_INFO.name,
        version: HOST_INFO.version,
        elicit: (params, signal) => {
          assertCurrent();
          return this.elicit(params, signal);
        },
        transport: browserMcpTransport(transport, {
          initialized: ({ instructions, serverInfo }) => {
            if (this.connectionVersion !== version) return;
            this.instructions = instructions;
            if (!this.configIcon) this.icon = pickIcon(serverInfo?.icons) ?? this.icon;
          },
          notification: (method, params) => {
            if (this.connectionVersion !== version) return;
            if (method === "notifications/tools/list_changed") {
              void this.loadTools(client)
                .then(() => this.notifyApps("tools"))
                .catch(console.error);
            } else if (method === "notifications/resources/list_changed") this.notifyApps("resources");
            else if (method === "notifications/prompts/list_changed") this.notifyApps("prompts");
            else if (method === "notifications/elicitation/complete" && typeof params?.elicitationId === "string") {
              const call = this.elicitations.get(params.elicitationId);
              this.elicitations.delete(params.elicitationId);
              if (!call?.controller.signal.aborted) call?.context?.onElicitationComplete?.(params.elicitationId);
            }
          },
          closed: () => {
            if (this.connectionVersion === version && this.client) {
              void this.disconnect();
              this.onDisconnected?.();
            }
          },
          sessionLost: (error, method) => {
            const activeClient = this.client;
            if (this.connectionVersion !== version || !activeClient || this.connecting) return;
            if (!this.recovery) {
              const promise = this.recoverSession(activeClient).finally(() => {
                if (this.recovery?.promise === promise) this.recovery = undefined;
              });
              this.recovery = { promise, rejectedPosts: new Set() };
              // Writes and discovery failures recover in the background.
              void promise.catch(() => {});
            }
            if (method === "tools/call") this.recovery.rejectedPosts.add(error);
          },
        }),
        clientOptions: {
          capabilities: {
            elicitation: { form: {}, url: {} },
            // Wingman cannot answer server sampling requests.
            sampling: undefined,
            extensions: { [MCP_UI_EXTENSION]: { mimeTypes: [RESOURCE_MIME_TYPE] } },
          },
        },
      });
      if (this.connectionVersion !== version) {
        await client.close();
        assertCurrent();
      }
    } catch (error) {
      await transport.close().catch(() => {});
      if (this.pendingTransport === transport) this.pendingTransport = undefined;
      assertCurrent();
      const cause = error instanceof Error && error.cause ? error.cause : error;
      if (cause instanceof McpAuthorizationPending) {
        try {
          await cause.authorization;
          assertCurrent();
        } finally {
          controller.abort();
        }
        await this.connectInternal(version, false);
        return;
      }
      controller.abort();
      if (this.connectionVersion === version) this.authProvider.cancelAuthorization();
      if (cause instanceof McpAuthRequiredError) throw cause;
      throw error;
    }
    this.client = client;
    this.pendingTransport = undefined;
    await this.loadTools(client);
    assertCurrent();
  }

  private async elicit(params: ElicitRequest["params"], signal: AbortSignal): Promise<ElicitResult> {
    const [call] = this.activeToolCalls;
    const context = call?.context;
    if (this.activeToolCalls.size !== 1 || !context?.elicit || call.controller.signal.aborted) {
      throw new Error("Elicitation requires a single active tool context");
    }
    signal = AbortSignal.any([signal, call.controller.signal]);
    const elicit = context.elicit.bind(context);
    const options = {
      signal,
      onCancel: () => call.controller.abort(new DOMException("MCP elicitation cancelled", "AbortError")),
    };
    // Capture the owner before queueing; the UI can show only one SDK input request at a time.
    const answer = this.pendingInput.then(() =>
      withAbort(signal, async () => {
        if (params.mode === "url") {
          const url = new URL(params.url);
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
            throw new Error("MCP elicitation URLs must use HTTP(S) without embedded credentials");
          this.elicitations.set(params.elicitationId, call);
          try {
            const result = await elicit(
              {
                mode: "url",
                message: params.message,
                source: this.name,
                url: params.url,
                elicitationId: params.elicitationId,
              },
              options,
            );
            signal.throwIfAborted();
            if (result.action !== "accept") this.elicitations.delete(params.elicitationId);
            return { action: result.action };
          } catch (error) {
            this.elicitations.delete(params.elicitationId);
            throw error;
          }
        }
        const result = await elicit(
          {
            message: params.message,
            source: this.name,
            requestedSchema: normalizeRequestedSchema(params.requestedSchema),
          },
          options,
        );
        signal.throwIfAborted();
        return result;
      }),
    );
    this.pendingInput = answer.then(
      () => undefined,
      () => undefined,
    );
    // Cancel the caller immediately without letting later forms bypass the queue.
    return withAbort(signal, () => answer);
  }

  disconnect(): Promise<void> {
    return this.endConnection(new Error("MCP connection changed; reload tools before calling"));
  }

  private endConnection(reason: unknown): Promise<void> {
    this.toolLifetime.abort(reason);
    this.toolLifetime = new AbortController();
    this.recovery = undefined;
    return this.closeSession();
  }

  private async closeSession(reason?: DOMException): Promise<void> {
    ++this.connectionVersion;
    this.connectionAbort?.abort(reason);
    this.authProvider.cancelAuthorization();
    this.connecting = undefined;
    const client = this.client;
    const transport = this.pendingTransport;
    this.client = null;
    this.pendingTransport = undefined;
    this.tools = [];
    this.instructions = undefined;
    this.discovery = undefined;
    this.toolDefinitions.clear();
    this.executableTools.clear();
    this.activeToolCalls.clear();
    this.elicitations.clear();
    this.notifyApps("disconnect");
    this.appListeners.clear();
    await Promise.allSettled([client?.close(), transport?.close()]);
  }

  private notifyApps(kind: AppNotification): void {
    for (const listener of this.appListeners) listener(kind);
  }

  private async recoverSession(client: NativeMCPClient): Promise<void> {
    // Let the SDK deliver the original HTTP failure before closing its transport.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (this.client !== client) return;
    const closing = this.closeSession(SESSION_EXPIRED);
    const version = this.connectionVersion;
    await closing;
    if (this.connectionVersion === version) await this.startConnection(true);
  }

  private loadTools(client: NativeMCPClient | undefined): Promise<void> {
    if (!client || this.client !== client) return Promise.resolve();
    if (this.discovery?.client === client) {
      this.discovery.dirty = true;
      return this.discovery.promise;
    }
    const discovery = { client, dirty: true, promise: Promise.resolve() };
    this.discovery = discovery;
    discovery.promise = Promise.resolve()
      .then(async () => {
        while (discovery.dirty && this.client === client) {
          discovery.dirty = false;
          const nativeTools = client.capabilities.tools ? await client.tools() : [];
          if (this.client !== client) return;
          if (discovery.dirty) continue;
          this.toolDefinitions = new Map(
            nativeTools.flatMap((tool) => [
              [tool.name, tool],
              [mcpToolName(this.id, tool.name), tool],
            ]),
          );
          this.executableTools.clear();
          const tools: Tool[] = [];
          for (const tool of nativeTools) {
            if (isToolVisibilityAppOnly(tool)) continue;
            let inputSchema: Tool["inputSchema"];
            try {
              inputSchema = convertMcpToolSchema(flattenToolSchema(tool.inputSchema));
            } catch (error) {
              console.warn(
                `Skipping MCP tool "${tool.name}" from provider "${this.id}": failed to convert input schema`,
                error,
              );
              continue;
            }
            this.executableTools.set(tool.name, { definition: tool, inputSchema });
            tools.push(this.toTool(tool, client, inputSchema));
          }
          this.tools = tools;
          this.onToolsChanged?.();
        }
      })
      .finally(() => {
        if (this.discovery === discovery) this.discovery = undefined;
      });
    return discovery.promise;
  }

  private isReadOnly(tool: MCPTool): boolean {
    return tool.annotations?.readOnlyHint ?? (this.id === "internet" && INTERNET_READS.has(tool.name));
  }

  private async recoveredTool(
    tool: MCPTool,
    args: Record<string, unknown>,
    lifetime: AbortSignal,
    context?: ToolContext,
    failure?: unknown,
  ) {
    const signal = context?.signal ? AbortSignal.any([context.signal, lifetime]) : lifetime;
    const recovery = this.recovery;
    if (recovery) await withAbort(signal, () => recovery.promise);
    signal.throwIfAborted();
    // Only published, model-visible tools are indexed here, by exact remote name.
    const current = this.executableTools.get(tool.name);
    if (!this.client || !current || (this.isReadOnly(tool) && !this.isReadOnly(current.definition)))
      throw failure ?? new Error("MCP tool changed; reload tools before calling");
    const input = parseWithStandardSchema<Record<string, unknown>>(current.inputSchema, args);
    return { client: this.client, tool: current.definition, args: input };
  }

  private toTool(tool: MCPTool, client: NativeMCPClient, inputSchema: Tool["inputSchema"]): Tool {
    const lifetime = this.toolLifetime.signal;
    const presentation = this.id === "internet" ? internetToolPresentation(tool.name) : {};
    const title =
      presentation.title ??
      tool.title ??
      (tool.annotations as { title?: string } | undefined)?.title ??
      getToolDisplayName(tool.name);
    const invoke = async (args: Record<string, unknown>, context?: ToolContext) => {
      annotateMcpSpan(this.url, this.id, tool.name, context);
      lifetime.throwIfAborted();
      let target = { client, tool, args };
      if (this.recovery || this.client !== client) target = await this.recoveredTool(tool, args, lifetime, context);
      const call = () => this.callTool(target.client, { name: target.tool.name, arguments: target.args }, context);
      let result: CallToolResult;
      try {
        result = await call();
      } catch (error) {
        context?.signal?.throwIfAborted();
        const rejected = error instanceof Error && this.recovery?.rejectedPosts.has(error);
        // A task that already started may still be polling when a sibling loses the session.
        const interrupted = error === SESSION_EXPIRED && target.tool.execution?.taskSupport !== "required";
        if ((!rejected && !interrupted) || !this.isReadOnly(target.tool)) throw error;
        target = await this.recoveredTool(target.tool, target.args, lifetime, context, error);
        result = await call();
      }
      context?.signal?.throwIfAborted();
      if (result.isError) {
        context?.setError?.({
          code: "MCP_TOOL_ERROR",
          message:
            result.content?.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") ||
            `MCP tool "${tool.name}" returned an error`,
        });
      }
      return { result, resultClient: target.client, resultTool: target.tool };
    };
    return {
      name: mcpToolName(this.id, tool.name),
      telemetry: { serverId: this.id, serverName: this.name, pluginId: this.pluginId },
      icon: pickIcon(tool.icons as McpIcon[] | undefined) ?? (typeof this.icon === "string" ? this.icon : undefined),
      description: tool.description || "",
      inputSchema,
      ...presentation,
      title,
      parallel: this.isReadOnly(tool),
      script: {
        outputSchema: tool.outputSchema,
        execute: async (args, context) => {
          const { result } = await invoke(args, context);
          if (result.structuredContent !== undefined) return result.structuredContent;
          const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
          if (text.trimStart().startsWith("{")) {
            try {
              return JSON.parse(text) as Record<string, unknown>;
            } catch {
              // Keep returning text when it does not encode a complete JSON object.
            }
          }
          return text;
        },
      },
      execute: async (args, execution) => {
        const context = execution?.context;
        const { result, resultClient, resultTool } = await invoke(args, context);
        let resourceUri: string | undefined;
        try {
          resourceUri = getToolUiResourceUri(resultTool);
        } catch (error) {
          console.warn(`Skipping invalid MCP UI resource URI for ${tool.name}:`, error);
        }
        if (resourceUri && execution?.emitCustomEvent) {
          const ui = resultTool._meta?.ui as { defaultDisplayMode?: string } | undefined;
          try {
            const read = await readResource(resultClient, resourceUri, context?.signal);
            context?.signal?.throwIfAborted();
            if (this.client !== resultClient) throw new Error("MCP connection changed while reading app");
            const resource = findUiResource(resourceUri, read.contents);
            if (!resource) throw new Error(`Invalid UI resource for ${tool.name}`);
            execution.emitCustomEvent("ui-resource", {
              resource: {
                uri: resourceUri,
                mimeType: RESOURCE_MIME_TYPE,
                ...("text" in resource ? { text: resource.text } : "blob" in resource ? { blob: resource.blob } : {}),
              },
              toolCallId: execution.toolCallId,
              serverId: this.id,
              toolName: tool.name,
              meta: {
                ...resource._meta,
                mcpResult: result,
                ...(ui?.defaultDisplayMode ? { appDisplayMode: ui.defaultDisplayMode } : {}),
              },
            });
          } catch (error) {
            context?.signal?.throwIfAborted();
            console.warn(`Failed to read MCP app resource ${resourceUri}:`, error);
          }
        }
        return processContent(result.content, resultClient, context?.signal);
      },
    };
  }

  private async callTool(
    client: NativeMCPClient,
    params: CallToolRequest["params"],
    context?: ToolContext,
  ): Promise<CallToolResult> {
    if (this.client !== client) throw new Error("MCP connection changed; reload tools before calling");
    const { controller, cleanup } = followAbortSignal(
      context?.signal,
      this.connectionAbort?.signal,
      AbortSignal.timeout(TOOL_TIMEOUT_MS),
    );
    const call: ActiveToolCall = { context, controller };
    this.activeToolCalls.add(call);
    try {
      let progress = -Infinity;
      const result = await client.callTool(params.name, params.arguments, {
        signal: controller.signal,
        timeout: TOOL_TIMEOUT_MS,
        onprogress: (update) => {
          if (controller.signal.aborted || this.client !== client || !this.activeToolCalls.has(call)) return;
          if (!Number.isFinite(update.progress) || update.progress <= progress) return;
          progress = update.progress;
          context?.setMeta?.({
            mcpProgress: {
              progress,
              ...(typeof update.total === "number" && Number.isFinite(update.total) && update.total > 0
                ? { total: update.total }
                : {}),
              ...(typeof update.message === "string" ? { message: update.message } : {}),
            },
          });
        },
      });
      controller.signal.throwIfAborted();
      if (this.client !== client) throw new Error("MCP connection changed during tool call");
      return result;
    } catch (error) {
      controller.signal.throwIfAborted();
      throw error;
    } finally {
      cleanup();
      controller.abort();
      this.activeToolCalls.delete(call);
      for (const [id, owner] of this.elicitations) {
        if (owner === call) this.elicitations.delete(id);
      }
    }
  }

  async restoreToolUI(
    app: UIResourcePart,
    args: Record<string, unknown>,
    storedResult: ToolResultPart,
    options: McpAppOptions,
  ): Promise<McpAppData> {
    options.signal?.throwIfAborted();
    const client = this.client;
    if (!client) throw new Error("MCP client not connected");

    // App-only structuredContent, _meta and original resource blocks are not
    // represented by native content. Older chats may only have native parts.
    const original = app.meta?.mcpResult as CallToolResult | undefined;
    const result: CallToolResult = {
      ...original,
      content:
        original?.content ??
        toolResultContent(storedResult).map((c) => {
          if (c.type === "text") return { type: "text" as const, text: c.content };
          if (c.type === "image" || c.type === "audio") {
            const match = mediaDataUrl(c)?.match(/^data:([^;]+);base64,(.+)$/);
            if (match)
              return {
                type: c.type,
                mimeType: match[1],
                data: match[2],
              };
          }
          return { type: "text" as const, text: JSON.stringify(c) };
        }),
      ...(storedResult.state === "error" ? { isError: true } : {}),
    };

    const { toolName, resource: savedResource } = app;
    const uiResourceUri = savedResource.uri;
    if (app.serverId !== this.id) throw new Error("MCP app belongs to a different server");
    const tool = this.toolDefinitions.get(toolName);
    if (!tool) throw new Error(`MCP tool definition not found for ${toolName}`);
    if (!uiResourceUri.startsWith("ui://")) throw new Error(`Invalid MCP UI resource URI: ${uiResourceUri}`);
    // Native parts retain the HTML from the originating call. Migrated chats
    // only have the URI, so read those resources when the app is opened.
    const contents: MCPResourceContents[] =
      typeof savedResource.text === "string" || typeof savedResource.blob === "string"
        ? [{ ...savedResource, _meta: app.meta } as MCPResourceContents]
        : (await readResource(client, uiResourceUri, options.signal)).contents;
    options.signal?.throwIfAborted();
    if (this.client !== client) throw new Error("MCP connection changed while opening app");
    const resource = findUiResource(uiResourceUri, contents);
    if (!resource) throw new Error(`Invalid UI resource for ${toolName}`);
    const capabilities = client.capabilities;
    const resourceMeta = resource._meta?.ui as McpUiResourceMeta | undefined;
    return {
      tool,
      input: args,
      result: toAppToolResult(result),
      html: getHtmlContent(resource),
      resourceMeta,
      capabilities: buildHostCapabilities(resourceMeta, capabilities),
      handlers: {
        oncalltool: async (params, extra) => {
          const definition = this.toolDefinitions.get(params.name);
          if (!definition || definition.name !== params.name || isToolVisibilityModelOnly(definition))
            throw new ProtocolError(ProtocolErrorCode.InvalidRequest, "Tool is not available to this app");
          return toAppToolResult(await this.callTool(client, params, { signal: extra.signal }));
        },
        onlistresources: async () => ({ resources: await client.resources() }),
        onreadresource: async ({ uri }, extra) => readResource(client, uri, extra.signal),
        onlistresourcetemplates: async () => ({ resourceTemplates: await client.resourceTemplates() }),
        onlistprompts: async () => ({ prompts: await client.prompts() }),
      },
      subscribe: (listener) => {
        this.appListeners.add(listener);
        return () => {
          this.appListeners.delete(listener);
        };
      },
    };
  }

  isConnected(): boolean {
    return this.client !== null;
  }
  isAuthBlocked(): boolean {
    return this.authProvider.isAuthBlocked();
  }
}

// TanStack's readResource currently has no signal parameter. Stop waiting and
// prevent stale results from reaching the UI when the owning run is cancelled.
function readResource(client: NativeMCPClient, uri: string, signal?: AbortSignal) {
  return signal ? withAbort(signal, () => client.readResource(uri)) : client.readResource(uri);
}

/** Derive a download filename from a resource URI (e.g. "runs://id/chart.png" -> "chart.png"). */
function filenameFromUri(uri: string | undefined, fallback = "resource"): string {
  const segment = uri?.split(/[?#]/)[0].split("/").filter(Boolean).pop();
  if (!segment) return fallback;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Convert MCP resource contents (embedded, or fetched via resources/read) into a
 * displayable block. Images/audio are surfaced as such (inline preview); everything
 * else becomes a file (type-specific preview + download button).
 */
function resourceToContent(res: MCPResourceContents, fallbackName?: string): ContentPart | null {
  const mimeType = (res.mimeType as string | undefined) || "application/octet-stream";
  const name = fallbackName ?? filenameFromUri(res.uri as string | undefined);

  let data: string;
  if ("blob" in res && typeof res.blob === "string") {
    data = `data:${mimeType};base64,${res.blob}`; // resource blobs are already base64
  } else if ("text" in res && typeof res.text === "string") {
    data = textToDataUrl(res.text, mimeType);
  } else {
    return null;
  }

  return mediaFromDataUrl(
    data,
    name,
    mimeType.startsWith("image/") ? "image" : mimeType.startsWith("audio/") ? "audio" : "document",
  );
}

/**
 * Fetch a resource_link's bytes via resources/read and map them. Resources can be
 * session-scoped and discarded after the run, so we fetch eagerly here (while alive)
 * rather than lazily on click. Falls back to a text marker if the fetch fails.
 */
async function resolveResourceLink(
  block: Extract<MCPContentBlock, { type: "resource_link" }>,
  client?: NativeMCPClient | null,
  signal?: AbortSignal,
): Promise<ContentPart[]> {
  const label = block.name || block.uri;
  if (!client) {
    return [{ type: "text", content: `[Resource: ${label}]` }];
  }
  try {
    const read = await readResource(client, block.uri, signal);
    signal?.throwIfAborted();
    const mapped = ((read.contents ?? []) as MCPResourceContents[])
      .map((c) => resourceToContent(c, block.name))
      .filter((c): c is ContentPart => c !== null);
    return mapped.length ? mapped : [{ type: "text", content: `[Resource: ${label}]` }];
  } catch (error) {
    signal?.throwIfAborted();
    console.error("Failed to read MCP resource link", block.uri, error);
    return [{ type: "text", content: `Could not load resource: ${label}` }];
  }
}

/** Map a single MCP content block to zero or more displayable blocks. */
async function processBlock(
  block: MCPContentBlock,
  client?: NativeMCPClient | null,
  signal?: AbortSignal,
): Promise<ContentPart[]> {
  switch (block.type) {
    case "text":
      return [{ type: "text", content: block.text || "" }];
    case "image":
      return [mediaFromDataUrl(`data:${block.mimeType || "image/png"};base64,${block.data || ""}`, undefined, "image")];
    case "audio":
      return [
        mediaFromDataUrl(`data:${block.mimeType || "audio/mpeg"};base64,${block.data || ""}`, undefined, "audio"),
      ];
    case "resource": {
      const mapped = resourceToContent(block.resource);
      return mapped ? [mapped] : [];
    }
    case "resource_link":
      return resolveResourceLink(block, client, signal);
    default:
      return [];
  }
}

async function processContent(
  input: MCPContentBlock[],
  client?: NativeMCPClient | null,
  signal?: AbortSignal,
): Promise<ContentPart[]> {
  if (!input?.length) {
    return [{ type: "text", content: "no content" }];
  }

  // Resource links resolve in parallel; original order is preserved.
  const result = (await Promise.all(input.map((block) => processBlock(block, client, signal)))).flat();

  return result.length ? result : [{ type: "text", content: JSON.stringify(input.length === 1 ? input[0] : input) }];
}

function annotateMcpSpan(serverUrl: string, serverId: string, toolName: string, toolContext?: ToolContext): void {
  const span = toolContext?.agentContext ? trace.getSpan(toolContext.agentContext) : trace.getActiveSpan();
  if (!span) return;

  span.setAttribute("mcp.method.name", "tools/call");
  span.setAttribute("wingman.mcp.server.id", serverId);
  span.setAttribute("gen_ai.tool.name", toolName);
  span.setAttribute("url.full", serverUrl);

  try {
    const url = new URL(serverUrl);
    if (url.hostname) span.setAttribute("server.address", url.hostname);
    if (url.port) span.setAttribute("server.port", Number(url.port));
    if (url.protocol) span.setAttribute("network.protocol.name", url.protocol.replace(":", ""));
  } catch {
    // Malformed URL — skip the standard server.* attributes.
  }
}

/**
 * Some model providers (Anthropic) reject `anyOf`, `oneOf` or `allOf` at the top
 * of a tool schema, e.g. "send query or queries". Offer every property on one
 * object instead; the server still enforces the alternatives it declared.
 */
export function flattenToolSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { anyOf, oneOf, allOf, ...root } = schema;
  if (anyOf === undefined && oneOf === undefined && allOf === undefined) return schema;
  const branches = (value: unknown) =>
    (Array.isArray(value) ? value : []).filter(
      (branch): branch is Record<string, unknown> => !!branch && typeof branch === "object" && !Array.isArray(branch),
    );
  const properties: Record<string, unknown> = {};
  const required = new Set(Array.isArray(root.required) ? root.required : []);
  for (const branch of [...branches(allOf), ...branches(anyOf), ...branches(oneOf)]) {
    const flat = flattenToolSchema(branch);
    Object.assign(properties, flat.properties);
    // Only `allOf` requirements hold for every call.
    if (branches(allOf).includes(branch) && Array.isArray(flat.required))
      for (const name of flat.required) required.add(name);
  }
  Object.assign(properties, root.properties);
  return { ...root, type: "object", properties, ...(required.size ? { required: [...required] } : {}) };
}

function normalizeRequestedSchema(
  schema:
    | {
        $schema?: string;
        type: "object";
        properties: Record<string, unknown>;
        required?: string[];
      }
    | undefined,
): ElicitationSchema | undefined {
  if (!schema) return undefined;
  return {
    $schema: schema.$schema,
    type: "object",
    properties: schema.properties as ElicitationSchema["properties"],
    required: schema.required,
  };
}
