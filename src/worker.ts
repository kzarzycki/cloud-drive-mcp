/**
 * Cloudflare Worker + Durable Object entrypoint for cloud-drive-mcp.
 *
 * All requests for a workspace route to a single Durable Object instance so
 * per-path write locks (KeyedMutex) and OAuth access-token caches are shared
 * across concurrent MCP clients.
 *
 * Front this Worker with Cloudflare Access (recommended) or set MCP_AUTH_TOKEN
 * as a Wrangler secret for static Bearer authentication.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createBackendFromEnv, type EnvRecord } from "./config.ts";
import { KeyedMutex } from "./lock.ts";
import { buildServer } from "./server.ts";
import {
  constantTimeEqual,
  DEFAULT_MAX_HTTP_BODY_BYTES,
  isOriginAllowed,
  parseAllowedOrigins,
  type StorageBackend,
} from "./types.ts";

interface DurableObjectIdLike {
  toString(): string;
}

interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): DurableObjectStubLike;
}

export interface WorkerEnv {
  WORKSPACE_COORDINATOR: DurableObjectNamespaceLike;
  WORKSPACE_KEY?: string;
  MCP_AUTH_TOKEN?: string;
  ALLOW_UNAUTHENTICATED?: string;
  ALLOWED_ORIGINS?: string;
  MAX_HTTP_BODY_BYTES?: string;
  [key: string]: unknown;
}

function toEnvRecord(env: WorkerEnv): EnvRecord {
  const out: EnvRecord = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function resolveMaxBodyBytes(raw: string | undefined): number {
  if (!raw) return DEFAULT_MAX_HTTP_BODY_BYTES;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_HTTP_BODY_BYTES;
}

async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return null;
    }
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export class WorkspaceCoordinator {
  private readonly env: WorkerEnv;
  private readonly mutex = new KeyedMutex();
  private backend: StorageBackend | null = null;

  constructor(_state: unknown, env: WorkerEnv) {
    this.env = env;
  }

  private getBackend(): StorageBackend {
    if (!this.backend) {
      this.backend = createBackendFromEnv(toEnvRecord(this.env));
    }
    return this.backend;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ status: "ok", server: "cloud-drive-mcp" });
    }
    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }

    const maxBodyBytes = resolveMaxBodyBytes(this.env.MAX_HTTP_BODY_BYTES);
    let forwardRequest = request;
    if (request.method === "POST") {
      const bodyBytes = await readBoundedBody(request, maxBodyBytes);
      if (bodyBytes === null) {
        return Response.json(
          { error: "PAYLOAD_TOO_LARGE", message: `Request body exceeds limit of ${maxBodyBytes} bytes` },
          { status: 413 },
        );
      }
      forwardRequest = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: bodyBytes.buffer as ArrayBuffer,
      });
    }

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = buildServer({
      backend: this.getBackend(),
      mutex: this.mutex,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(forwardRequest);
    } finally {
      await server.close();
    }
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ status: "ok", server: "cloud-drive-mcp" });
    }

    if (url.pathname === "/mcp") {
      const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
      if (!isOriginAllowed(request.headers.get("Origin"), url.origin, allowedOrigins)) {
        return new Response("Forbidden: Origin not allowed", { status: 403 });
      }

      const authToken = (env.MCP_AUTH_TOKEN ?? "").trim();
      if (!authToken) {
        if (env.ALLOW_UNAUTHENTICATED !== "true") {
          return new Response("Server misconfigured: MCP_AUTH_TOKEN is required", { status: 500 });
        }
        console.warn("WARNING: cloud-drive-mcp Worker running WITHOUT authentication (ALLOW_UNAUTHENTICATED=true)");
      } else {
        const auth = request.headers.get("Authorization") ?? "";
        if (!(await constantTimeEqual(auth, `Bearer ${authToken}`))) {
          return new Response("Unauthorized", { status: 401 });
        }
      }
    }

    const key = env.WORKSPACE_KEY ?? "default";
    const id = env.WORKSPACE_COORDINATOR.idFromName(key);
    const stub = env.WORKSPACE_COORDINATOR.get(id);
    return stub.fetch(request);
  },
};
