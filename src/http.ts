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
import { buildServer, isMainModule } from "./server.ts";
import {
  CloudDriveError,
  constantTimeEqual,
  DEFAULT_MAX_HTTP_BODY_BYTES,
  isOriginAllowed,
  parseAllowedOrigins,
  type StorageBackend,
} from "./types.ts";
import { isWatchableDriveBackend, OverwriteWatcher, type OverwriteWatchMode, parseWatchMode } from "./watcher.ts";

export interface HttpServerOptions {
  backend?: StorageBackend;
  authToken?: string;
  allowUnauthenticated?: boolean;
  allowedOrigins?: string[];
  maxBodyBytes?: number;
  overwriteWatchMode?: OverwriteWatchMode;
  overwriteWatchIntervalMs?: number;
  overwriteWatchTtlMs?: number;
  host?: string;
  port?: number;
}

class HttpStatusError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function readJsonBody(req: IncomingMessage, maxBodyBytes: number): Promise<unknown> {
  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      throw new HttpStatusError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds limit of ${maxBodyBytes} bytes`);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes > maxBodyBytes) {
      throw new HttpStatusError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds limit of ${maxBodyBytes} bytes`);
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpStatusError(400, "BAD_REQUEST", "Invalid JSON request body");
  }
}

export function createHttpServer(options: HttpServerOptions = {}): Server {
  const backend = options.backend ?? createBackendFromEnv(process.env as EnvRecord);
  const mutex = new KeyedMutex();
  const authToken = (options.authToken ?? process.env.MCP_AUTH_TOKEN ?? "").trim();
  const allowUnauthenticated = options.allowUnauthenticated ?? process.env.ALLOW_UNAUTHENTICATED === "true";
  const allowedOrigins = options.allowedOrigins ?? parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
  const envMaxBody = process.env.MAX_HTTP_BODY_BYTES ? Number(process.env.MAX_HTTP_BODY_BYTES) : undefined;
  const maxBodyBytes =
    options.maxBodyBytes ??
    (envMaxBody && Number.isFinite(envMaxBody) && envMaxBody > 0 ? envMaxBody : DEFAULT_MAX_HTTP_BODY_BYTES);

  if (!authToken) {
    if (!allowUnauthenticated) {
      throw new CloudDriveError(
        "CONFIG_ERROR",
        "MCP_AUTH_TOKEN is required unless ALLOW_UNAUTHENTICATED=true is explicitly set",
      );
    }
    console.warn("WARNING: cloud-drive-mcp HTTP server running WITHOUT authentication (ALLOW_UNAUTHENTICATED=true)");
  }

  const watchMode = options.overwriteWatchMode ?? parseWatchMode(process.env.OVERWRITE_WATCH_MODE);
  const envWatchInterval = process.env.OVERWRITE_WATCH_INTERVAL_MS
    ? Number(process.env.OVERWRITE_WATCH_INTERVAL_MS)
    : undefined;
  const envWatchTtl = process.env.OVERWRITE_WATCH_TTL_MS ? Number(process.env.OVERWRITE_WATCH_TTL_MS) : undefined;
  let watcher: OverwriteWatcher | null = null;
  if (watchMode !== "off") {
    if (isWatchableDriveBackend(backend)) {
      watcher = new OverwriteWatcher({
        backend,
        mode: watchMode,
        intervalMs:
          options.overwriteWatchIntervalMs ??
          (envWatchInterval && Number.isFinite(envWatchInterval) ? envWatchInterval : undefined),
        ttlMs: options.overwriteWatchTtlMs ?? (envWatchTtl && Number.isFinite(envWatchTtl) ? envWatchTtl : undefined),
      });
      watcher.start();
    } else {
      console.warn(
        `INFO: OVERWRITE_WATCH_MODE=${watchMode} ignored because the active backend enforces preconditions natively or does not expose Drive changes.`,
      );
    }
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      if (url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        const payload: Record<string, unknown> = { status: "ok", server: "cloud-drive-mcp" };
        if (watcher) payload.overwriteWatch = watcher.getStatus();
        res.end(JSON.stringify(payload));
        return;
      }

      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }

      if (!isOriginAllowed(req.headers.origin, url.origin, allowedOrigins)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden: Origin not allowed");
        return;
      }

      if (authToken) {
        const auth = req.headers.authorization ?? "";
        if (!(await constantTimeEqual(auth, `Bearer ${authToken}`))) {
          res.writeHead(401, { "Content-Type": "text/plain" });
          res.end("Unauthorized");
          return;
        }
      }

      const body = req.method === "POST" ? await readJsonBody(req, maxBodyBytes) : undefined;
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
        if (err instanceof HttpStatusError) {
          res.writeHead(err.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.code, message: err.message }));
          return;
        }
        console.error("Unhandled HTTP server error:", err);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "INTERNAL_ERROR", message: "Internal Server Error" }));
      }
    }
  });
  if (watcher) {
    server.on("close", () => watcher.stop());
  }
  return server;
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

if (isMainModule(import.meta.url, process.argv[1])) {
  void startHttpServer().then(({ url }) => {
    console.log(`cloud-drive-mcp listening on ${url}/mcp`);
  });
}
