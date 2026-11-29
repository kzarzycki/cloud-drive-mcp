/**
 * Self-hosted Node.js Streamable HTTP entrypoint for cloud-drive-mcp.
 *
 * Run directly on your own server / Docker / Tailscale Serve with zero
 * third-party edge proxy in the data path.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createBackendFromEnv, type EnvRecord } from "./config.ts";
import { KeyedMutex } from "./lock.ts";
import { buildServer } from "./server.ts";
import type { StorageBackend } from "./types.ts";

export interface HttpServerOptions {
  backend?: StorageBackend;
  authToken?: string;
  host?: string;
  port?: number;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

export function createHttpServer(options: HttpServerOptions = {}): Server {
  const backend = options.backend ?? createBackendFromEnv(process.env as EnvRecord);
  const mutex = new KeyedMutex();
  const authToken = options.authToken ?? process.env.MCP_AUTH_TOKEN?.trim() ?? "";

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", server: "cloud-drive-mcp" }));
        return;
      }

      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }

      if (authToken) {
        const auth = req.headers.authorization ?? "";
        if (!timingSafeEqual(auth, `Bearer ${authToken}`)) {
          res.writeHead(401, { "Content-Type": "text/plain" });
          res.end("Unauthorized");
          return;
        }
      }

      const body = req.method === "POST" ? await readJsonBody(req) : undefined;
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const mcp = buildServer({ backend, mutex });
      await mcp.connect(transport);
      try {
        await transport.handleRequest(req, res, body);
      } finally {
        await mcp.close();
      }
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : String(err);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "BAD_REQUEST", message }));
      }
    }
  });
}

export function startHttpServer(options: HttpServerOptions = {}): Promise<{ server: Server; url: string }> {
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  const port = options.port ?? Number(process.env.PORT ?? "8787");
  const server = createHttpServer(options);
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({ server, url: `http://${host}:${boundPort}` });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void startHttpServer().then(({ url }) => {
    console.log(`cloud-drive-mcp listening on ${url}/mcp`);
  });
}
