import { describe, expect, test } from "vitest";
import worker, { type WorkerEnv, WorkspaceCoordinator } from "../src/worker.ts";

function makeEnv(authToken?: string): WorkerEnv {
  let coordinator: WorkspaceCoordinator | null = null;
  const env: WorkerEnv = {
    STORAGE_BACKEND: "memory",
    MCP_AUTH_TOKEN: authToken,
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

describe("Cloudflare Worker entrypoint", () => {
  test("serves /health without auth and gates /mcp when MCP_AUTH_TOKEN is set", async () => {
    const env = makeEnv("secret-token");

    const health = await worker.fetch(new Request("https://example.test/health"), env);
    expect(health.status).toBe(200);

    const unauth = await worker.fetch(new Request("https://example.test/mcp", { method: "POST" }), env);
    expect(unauth.status).toBe(401);

    const initRes = await worker.fetch(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-token",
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
            clientInfo: { name: "test", version: "0.1.0" },
          },
        }),
      }),
      env,
    );
    expect(initRes.status).toBe(200);
    const body = await initRes.text();
    expect(body).toContain("cloud-drive-mcp");
  });
});
