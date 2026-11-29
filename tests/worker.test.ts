import { afterEach, describe, expect, test, vi } from "vitest";
import worker, { type WorkerEnv, WorkspaceCoordinator } from "../src/worker.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

function makeEnv(extra: Partial<WorkerEnv> = {}): WorkerEnv {
  let coordinator: WorkspaceCoordinator | null = null;
  const env: WorkerEnv = {
    STORAGE_BACKEND: "memory",
    ...extra,
    WORKSPACE_COORDINATOR: {
      idFromName: (name: string) => ({ toString: () => name }),
      get: () => ({
        fetch: async (req: Request) => {
          if (!coordinator) coordinator = new WorkspaceCoordinator({}, env);
          return coordinator.fetch(req);
        },
      }),
    },
  };
  return env;
}

const INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "0.1.0" },
  },
});

describe("Cloudflare Worker entrypoint", () => {
  test("fails closed when MCP_AUTH_TOKEN is unset or whitespace unless ALLOW_UNAUTHENTICATED=true", async () => {
    const resUnset = await worker.fetch(new Request("https://example.test/mcp", { method: "POST" }), makeEnv());
    expect(resUnset.status).toBe(500);

    const resSpaces = await worker.fetch(
      new Request("https://example.test/mcp", { method: "POST" }),
      makeEnv({ MCP_AUTH_TOKEN: "   " }),
    );
    expect(resSpaces.status).toBe(500);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resAllowed = await worker.fetch(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: INIT_BODY,
      }),
      makeEnv({ ALLOW_UNAUTHENTICATED: "true" }),
    );
    expect(resAllowed.status).toBe(200);
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  test("serves /health without auth, trims MCP_AUTH_TOKEN, validates Origin, and enforces body size limit", async () => {
    const env = makeEnv({
      MCP_AUTH_TOKEN: "  secret-token  ",
      ALLOWED_ORIGINS: "https://app.example.test",
      MAX_HTTP_BODY_BYTES: "512",
    });

    const health = await worker.fetch(new Request("https://example.test/health"), env);
    expect(health.status).toBe(200);

    const badOrigin = await worker.fetch(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: { Origin: "https://evil.example", Authorization: "Bearer secret-token" },
      }),
      env,
    );
    expect(badOrigin.status).toBe(403);

    const unauth = await worker.fetch(new Request("https://example.test/mcp", { method: "POST" }), env);
    expect(unauth.status).toBe(401);

    // Declared Content-Length > limit -> 413
    const tooLargeHeader = await worker.fetch(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-token",
          Origin: "https://app.example.test",
          "Content-Length": "1024",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      env,
    );
    expect(tooLargeHeader.status).toBe(413);

    // Streamed body > limit -> 413
    const tooLargeBody = await worker.fetch(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-token",
          Origin: "https://app.example.test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pad: "x".repeat(600) }),
      }),
      env,
    );
    expect(tooLargeBody.status).toBe(413);

    const initRes = await worker.fetch(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-token",
          Origin: "https://app.example.test",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: INIT_BODY,
      }),
      env,
    );
    expect(initRes.status).toBe(200);
    const body = await initRes.text();
    expect(body).toContain("cloud-drive-mcp");
  });
});
