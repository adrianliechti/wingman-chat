import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { z } from "zod";

type Session = {
  server: McpServer;
  transport: WebStandardStreamableHTTPServerTransport;
  timer: NodeJS.Timeout;
};

/** A stateful MCP endpoint. The counter outlives individual client sessions. */
export async function startExpiringServer(idleMs = 5000) {
  const sessions = new Map<string, Session>();
  const stats = { initialized: 0, expired: 0, rejected: 0, reads: 0, writes: 0 };

  async function closeSession(id: string) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    await session.server.close();
  }

  async function initialize() {
    const id = crypto.randomUUID();
    const server = new McpServer(
      { name: "expiring-counter", version: "1" },
      { supportedProtocolVersions: ["2025-11-25"] },
    );
    const result = () => ({ content: [{ type: "text" as const, text: String(stats.writes) }] });
    server.registerTool("read_counter", { inputSchema: z.object({}), annotations: { readOnlyHint: true } }, () => {
      stats.reads++;
      return result();
    });
    server.registerTool("increment", { inputSchema: z.object({}), annotations: { readOnlyHint: false } }, () => {
      stats.writes++;
      return result();
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      enableJsonResponse: true,
      onsessioninitialized: () => {
        stats.initialized++;
        const timer = setTimeout(() => {
          stats.expired++;
          void closeSession(id);
        }, idleMs);
        sessions.set(id, { server, transport, timer });
      },
    });
    await server.connect(transport);
    return transport;
  }

  async function handle(request: IncomingMessage) {
    if (request.url !== "/mcp") return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const body = JSON.parse(await text(request));
    const headers = new Headers();
    for (const [key, value] of Object.entries(request.headers)) {
      if (typeof value === "string") headers.set(key, value);
    }
    const id = headers.get("mcp-session-id");
    if (!id && body.method === "server/discover") {
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } });
    }

    let transport: WebStandardStreamableHTTPServerTransport;
    if (!id && body.method === "initialize") {
      transport = await initialize();
    } else {
      if (!id) return new Response("missing session ID", { status: 400 });
      const session = sessions.get(id);
      if (!session) {
        stats.rejected++;
        return new Response("session not found", { status: 404 });
      }
      session.timer.refresh();
      transport = session.transport;
    }
    return transport.handleRequest(new Request(url, { method: "POST", headers }), { parsedBody: body });
  }

  const http = createServer((request, response) => {
    void handle(request)
      .then(async (result) => {
        const body = await result.text();
        response.writeHead(result.status, Object.fromEntries(result.headers));
        response.end(body);
      })
      .catch((error) => response.destroy(error));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing MCP port");
  const url = `http://127.0.0.1:${address.port}/mcp`;
  return {
    url,
    stats,
    async close() {
      const closed = once(http, "close");
      http.close();
      http.closeAllConnections();
      await closed;
      await Promise.all([...sessions.keys()].map(closeSession));
    },
  };
}

if (import.meta.main) {
  const server = await startExpiringServer();
  console.log(`Counter MCP listening at ${server.url} (sessions expire after 5 seconds idle)`);
}
