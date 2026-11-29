import type { Server } from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import { MemoryBackend } from "../src/backends/memory.ts";
import { startHttpServer } from "../src/http.ts";

let activeServer: Server | null = null;

afterEach(async () => {
  if (activeServer) {
    await new Promise<void>((resolve) => activeServer?.close(() => resolve()));
    activeServer = null;
  }
});

describe("Self-hosted Node Streamable HTTP server", () => {
  test("serves /health, enforces MCP_AUTH_TOKEN on /mcp, and handles initialize", async () => {
    const started = await startHttpServer({
      backend: new MemoryBackend({ initialFiles: { "STATUS.md": "# ok\n" } }),
      authToken: "node-secret",
      host: "127.0.0.1",
      port: 0,
    });
    activeServer = started.server;

    const health = await fetch(`${started.url}/health`);
    expect(health.status).toBe(200);

    const unauth = await fetch(`${started.url}/mcp`, { method: "POST" });
    expect(unauth.status).toBe(401);

    const init = await fetch(`${started.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer node-secret",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "http-test", version: "0.1.0" },
        },
      }),
    });
    expect(init.status).toBe(200);
    const body = await init.text();
    expect(body).toContain("cloud-drive-mcp");
  });
});
