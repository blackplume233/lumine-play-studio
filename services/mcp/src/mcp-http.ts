import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ControlClient } from "./control.js";
import { createMcpServer } from "./mcp-server.js";

export interface HttpServerOptions {
  client: ControlClient;
  port: number;
  token?: string;
}

export interface RunningHttpServer {
  url: string;
  port: number;
  server: Server;
  close: () => Promise<void>;
}

interface SessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastActive: number;
  active: number;
}

const MAX_SESSIONS = 64;
const SESSION_IDLE_MS = 30 * 60_000;

function headerText(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function hostAllowed(req: IncomingMessage, port: number): boolean {
  const host = headerText(req.headers.host)?.toLowerCase();
  return Boolean(host && [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host));
}

function originAllowed(req: IncomingMessage, port: number): boolean {
  const origin = headerText(req.headers.origin);
  if (!origin) return true;
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`].includes(origin);
}

function tokenAllowed(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const header = headerText(req.headers.authorization) ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return false;
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function rpcError(res: ServerResponse, status: number, code: number, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function plainError(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", ...headers });
  res.end(message);
}

/**
 * Start the local Streamable HTTP transport. It only binds 127.0.0.1, rejects
 * non-loopback Host and Origin headers, and optionally requires a bearer token.
 */
export async function startHttpServer(options: HttpServerOptions): Promise<RunningHttpServer> {
  const sessions = new Map<string, SessionEntry>();
  let closing = false;

  let actualPort = options.port;

  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!hostAllowed(req, actualPort)) {
        plainError(res, 403, "仅接受回环 Host");
        return;
      }
      if (!originAllowed(req, actualPort)) {
        plainError(res, 403, "仅接受回环 Origin");
        return;
      }
      if (url.pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, service: "lumine-mcp" }));
        return;
      }
      if (url.pathname !== "/mcp" && url.pathname !== "/mcp/") {
        plainError(res, 404, "未找到");
        return;
      }
      if (!tokenAllowed(req, options.token)) {
        res.setHeader("www-authenticate", "Bearer");
        rpcError(res, 401, -32000, "需要有效的 Bearer 令牌");
        return;
      }
      if (closing) {
        rpcError(res, 503, -32000, "服务正在关闭");
        return;
      }

      if (req.method === "POST") {
        const sessionId = headerText(req.headers["mcp-session-id"]);
        if (sessionId) {
          const session = sessions.get(sessionId);
          if (!session) {
            rpcError(res, 404, -32001, "会话不存在或已过期");
            return;
          }
          res.once("close", () => {
            if (!res.writableEnded) {
              // 客户端在请求完成前断开：关闭会话传输会中止所有在途工具处理器，
              // 从而中断发往 Control 的请求，由 Control 撤销授权并释放输入。
              sessions.delete(sessionId);
              void session.transport.close().catch(() => {});
            }
          });
          session.lastActive = Date.now();
          session.active += 1;
          try {
            await session.transport.handleRequest(req, res);
          } catch (error) {
            sessions.delete(sessionId);
            void session.transport.close().catch(() => {});
            throw error;
          } finally {
            session.active -= 1;
            session.lastActive = Date.now();
          }
          return;
        }
        if (sessions.size >= MAX_SESSIONS) {
          rpcError(res, 503, -32000, "会话数量已达上限");
          return;
        }

        let transport!: StreamableHTTPServerTransport;
        const server = createMcpServer(options.client);
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            sessions.set(id, { server, transport, lastActive: Date.now(), active: 0 });
          },
          onsessionclosed: (id) => {
            sessions.delete(id);
          },
        });
        transport.onclose = () => {
          const id = transport.sessionId;
          if (id) sessions.delete(id);
        };
        await server.connect(transport);
        res.once("close", () => {
          if (!res.writableEnded) {
            if (transport.sessionId) sessions.delete(transport.sessionId);
            void transport.close().catch(() => {});
            void server.close().catch(() => {});
          }
        });
        try {
          await transport.handleRequest(req, res);
        } catch (error) {
          if (transport.sessionId) sessions.delete(transport.sessionId);
          await transport.close().catch(() => {});
          await server.close().catch(() => {});
          throw error;
        }
        if (!transport.sessionId) {
          await server.close().catch(() => {});
          await transport.close().catch(() => {});
        }
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        const sessionId = headerText(req.headers["mcp-session-id"]);
        if (!sessionId) {
          rpcError(res, 400, -32000, "缺少 mcp-session-id");
          return;
        }
        const session = sessions.get(sessionId);
        if (!session) {
          rpcError(res, 404, -32001, "会话不存在或已过期");
          return;
        }
        session.lastActive = Date.now();
        session.active += 1;
        try {
          await session.transport.handleRequest(req, res);
        } finally {
          session.active -= 1;
          session.lastActive = Date.now();
        }
        return;
      }

      res.writeHead(405, { allow: "GET, POST, DELETE" });
      res.end();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`lumine-mcp HTTP 请求失败：${message}\n`);
      rpcError(res, 500, -32603, "内部错误");
    }
  });

  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 60_000;
  httpServer.keepAliveTimeout = 65_000;
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of sessions) {
      if (entry.active === 0 && now - entry.lastActive > SESSION_IDLE_MS) {
        sessions.delete(id);
        void entry.transport.close().catch(() => {});
        void entry.server.close().catch(() => {});
      }
    }
  }, 60_000);
  sweep.unref();
  httpServer.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  const listening = Promise.withResolvers<void>();
  httpServer.once("error", listening.reject);
  httpServer.listen(options.port, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    httpServer.close();
    throw new Error("无法确定 MCP HTTP 监听端口");
  }
  actualPort = address.port;

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    closing = true;
    clearInterval(sweep);
    const entries = [...sessions.values()];
    sessions.clear();
    await Promise.all(entries.map(async (entry) => {
      await entry.transport.close().catch(() => {});
      await entry.server.close().catch(() => {});
    }));
    httpServer.closeAllConnections?.();
    const stopped = Promise.withResolvers<void>();
    httpServer.close(() => stopped.resolve());
    await stopped.promise;
  }

  return {
    url: `http://127.0.0.1:${actualPort}/mcp`,
    port: actualPort,
    server: httpServer,
    close,
  };
}
