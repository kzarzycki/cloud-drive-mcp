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
import type { StorageBackend } from "./types.ts";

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
  [key: string]: unknown;
}

function toEnvRecord(env: WorkerEnv): EnvRecord {
  const out: EnvRecord = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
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

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = buildServer({
      backend: this.getBackend(),
      mutex: this.mutex,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ status: "ok", server: "cloud-drive-mcp" });
    }

    if (env.MCP_AUTH_TOKEN) {
      const auth = request.headers.get("Authorization") ?? "";
      const expected = `Bearer ${env.MCP_AUTH_TOKEN}`;
      if (!timingSafeEqual(auth, expected)) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    const key = env.WORKSPACE_KEY ?? "default";
    const id = env.WORKSPACE_COORDINATOR.idFromName(key);
    const stub = env.WORKSPACE_COORDINATOR.get(id);
    return stub.fetch(request);
  },
};
