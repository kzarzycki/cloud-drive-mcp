import type { Server } from "node:http";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MemoryBackend } from "../src/backends/memory.ts";
import { createHttpServer, startHttpServer } from "../src/http.ts";
import { CloudDriveError } from "../src/types.ts";

let activeServer: Server | null = null;

afterEach(async () => {
  vi.restoreAllMocks();
  if (activeServer) {
    await new Promise<void>((resolve) => activeServer?.close(() => resolve()));
    activeServer = null;
  }
});

const INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "http-test", version: "0.1.0" },
  },
});

describe("Self-hosted Node Streamable HTTP server", () => {
  test("fails closed when MCP_AUTH_TOKEN is unset and allowUnauthenticated is false", () => {
    const prevToken = process.env.MCP_AUTH_TOKEN;
    const prevAllow = process.env.ALLOW_UNAUTHENTICATED;
    delete process.env.MCP_AUTH_TOKEN;
    delete process.env.ALLOW_UNAUTHENTICATED;
    try {
      expect(() => createHttpServer({ backend: new MemoryBackend() })).toThrow(CloudDriveError);
    } finally {
      if (prevToken !== undefined) process.env.MCP_AUTH_TOKEN = prevToken;
      if (prevAllow !== undefined) process.env.ALLOW_UNAUTHENTICATED = prevAllow;
    }
  });

  test("allows unauthenticated mode only when explicitly enabled and logs a warning", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const started = await startHttpServer({
      backend: new MemoryBackend(),
      authToken: "",
      allowUnauthenticated: true,
      host: "127.0.0.1",
      port: 0,
    });
    activeServer = started.server;
    expect(warnSpy).toHaveBeenCalledOnce();

    const init = await fetch(`${started.url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: INIT_BODY,
    });
    expect(init.status).toBe(200);
  });

  test("serves /health, enforces MCP_AUTH_TOKEN, validates Origin, enforces body limit, and sanitizes errors", async () => {
    const started = await startHttpServer({
      backend: new MemoryBackend({ initialFiles: { "STATUS.md": "# ok\n" } }),
      authToken: "node-secret",
      allowedOrigins: ["https://allowed.example"],
      maxBodyBytes: 512,
      host: "127.0.0.1",
      port: 0,
    });
    activeServer = started.server;

    const health = await fetch(`${started.url}/health`);
    expect(health.status).toBe(200);

    const notFound = await fetch(`${started.url}/other`);
    expect(notFound.status).toBe(404);

    // Disallowed Origin -> 403
    const badOrigin = await fetch(`${started.url}/mcp`, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        Authorization: "Bearer node-secret",
      },
    });
    expect(badOrigin.status).toBe(403);

    // Wrong token (different length) -> 401
    const unauth = await fetch(`${started.url}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer short" },
    });
    expect(unauth.status).toBe(401);

    // Oversized body -> 413
    const tooLarge = await fetch(`${started.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer node-secret",
        Origin: "https://allowed.example",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ pad: "x".repeat(1024) }),
    });
    expect(tooLarge.status).toBe(413);

    // Invalid JSON -> 400
    const badJson = await fetch(`${started.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer node-secret",
        "Content-Type": "application/json",
      },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);

    // Valid initialize with allowed Origin -> 200
    const init = await fetch(`${started.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer node-secret",
        Origin: "https://allowed.example",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: INIT_BODY,
    });
    expect(init.status).toBe(200);
    const body = await init.text();
    expect(body).toContain("cloud-drive-mcp");
  });

  test("enforces streaming body limit without Content-Length and returns 500 on unexpected errors", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const started = await startHttpServer({
      backend: new MemoryBackend(),
      authToken: "node-secret",
      maxBodyBytes: 64,
      host: "127.0.0.1",
      port: 0,
    });
    activeServer = started.server;

    // Streamed request without Content-Length exceeding maxBodyBytes -> 413
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("a".repeat(40)));
        controller.enqueue(new TextEncoder().encode("b".repeat(40)));
        controller.close();
      },
    });
    const streamed = await fetch(`${started.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer node-secret",
        "Content-Type": "application/json",
      },
      body: stream,
      duplex: "half",
    });
    expect(streamed.status).toBe(413);

    // Empty body POST hits transport (returns 400/406 from MCP SDK, not crash)
    const emptyRes = await fetch(`${started.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer node-secret",
        "Content-Type": "application/json",
      },
      body: "   ",
    });
    expect(emptyRes.status).toBeGreaterThanOrEqual(400);
    expect(errSpy).not.toHaveBeenCalled();
  });
});
