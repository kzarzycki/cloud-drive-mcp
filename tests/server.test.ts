import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test } from "vitest";
import { MemoryBackend } from "../src/backends/memory.ts";
import { buildServer } from "../src/server.ts";
import { normalizeRelativePath, PathValidationError } from "../src/types.ts";

async function connectPair(backend: MemoryBackend) {
  const server = buildServer({ backend });
  const client = new Client({ name: "test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

function parseResult(result: unknown) {
  const r = result as { content?: Array<{ type: string; text: string }>; isError?: boolean };
  const items = r.content ?? [];
  return { isError: Boolean(r.isError), data: JSON.parse(items[0].text) };
}

describe("normalizeRelativePath (root-folder jail)", () => {
  test("accepts clean relative paths", () => {
    expect(normalizeRelativePath("STATUS.md")).toBe("STATUS.md");
    expect(normalizeRelativePath("projects/a/note.md")).toBe("projects/a/note.md");
    expect(normalizeRelativePath("", true)).toBe("");
    expect(normalizeRelativePath(".", true)).toBe("");
  });

  test("rejects traversal, absolute paths, and backslashes", () => {
    for (const bad of ["../secret.txt", "a/../../b", "/etc/passwd", "a\\b", "a//b", ""]) {
      expect(() => normalizeRelativePath(bad)).toThrow(PathValidationError);
    }
  });
});

describe("MCP tools & optimistic concurrency", () => {
  test("create, read, patch, list, search, and trash lifecycle", async () => {
    const backend = new MemoryBackend();
    const { client } = await connectPair(backend);

    const created = parseResult(
      await client.callTool({
        name: "write_file",
        arguments: { path: "notes/STATUS.md", content: "# Status\n- state: open\n", expected_version: null },
      }),
    );
    expect(created.isError).toBe(false);
    const v1 = created.data.version as string;

    // Duplicate create fails with ALREADY_EXISTS
    const dup = parseResult(
      await client.callTool({
        name: "write_file",
        arguments: { path: "notes/STATUS.md", content: "dup", expected_version: null },
      }),
    );
    expect(dup.isError).toBe(true);
    expect(dup.data.error).toBe("ALREADY_EXISTS");

    // Read returns content and matching version
    const read = parseResult(await client.callTool({ name: "read_file", arguments: { path: "notes/STATUS.md" } }));
    expect(read.isError).toBe(false);
    expect(read.data.version).toBe(v1);
    expect(read.data.content).toContain("state: open");

    // Patch succeeds with v1
    const patched = parseResult(
      await client.callTool({
        name: "patch_file",
        arguments: {
          path: "notes/STATUS.md",
          old_text: "state: open",
          new_text: "state: done",
          expected_version: v1,
        },
      }),
    );
    expect(patched.isError).toBe(false);
    const v2 = patched.data.version as string;
    expect(v2).not.toBe(v1);

    // List and search find the file
    const listed = parseResult(await client.callTool({ name: "list_tree", arguments: { path: "", depth: 3 } }));
    expect(listed.data.entries.map((e: { path: string }) => e.path)).toContain("notes/STATUS.md");

    const searched = parseResult(await client.callTool({ name: "search_files", arguments: { query: "done" } }));
    expect(searched.data.matches).toHaveLength(1);
    expect(searched.data.matches[0].path).toBe("notes/STATUS.md");

    // Stale delete fails; fresh delete trashes
    const staleDel = parseResult(
      await client.callTool({ name: "delete_file", arguments: { path: "notes/STATUS.md", expected_version: v1 } }),
    );
    expect(staleDel.isError).toBe(true);
    expect(staleDel.data.error).toBe("CONFLICT");

    const del = parseResult(
      await client.callTool({ name: "delete_file", arguments: { path: "notes/STATUS.md", expected_version: v2 } }),
    );
    expect(del.isError).toBe(false);
    expect(backend.isTrashed("notes/STATUS.md")).toBe(true);
  });

  test("5-way concurrent write_file race: 1 winner, 4 CONFLICT, 0 silent losses", async () => {
    const backend = new MemoryBackend({
      initialFiles: { "race.md": "# Race\ninitial\n" },
      writeDelayMs: 15,
    });
    const { client } = await connectPair(backend);

    const initial = parseResult(await client.callTool({ name: "read_file", arguments: { path: "race.md" } }));
    const baseVersion = initial.data.version as string;

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(async (n) =>
        parseResult(
          await client.callTool({
            name: "write_file",
            arguments: {
              path: "race.md",
              content: `# Race\nwriter-${n}\n`,
              expected_version: baseVersion,
            },
          }),
        ),
      ),
    );

    const winners = results.filter((r) => !r.isError);
    const conflicts = results.filter((r) => r.isError && r.data.error === "CONFLICT");
    expect(winners).toHaveLength(1);
    expect(conflicts).toHaveLength(4);
  });

  test("5-way concurrent append_event produces 5 unique immutable files", async () => {
    const backend = new MemoryBackend({ writeDelayMs: 5 });
    const { client } = await connectPair(backend);

    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(async (n) =>
        parseResult(
          await client.callTool({
            name: "append_event",
            arguments: { dir: "events", prefix: `agent-${n}`, payload: JSON.stringify({ n }) },
          }),
        ),
      ),
    );

    expect(results.every((r) => !r.isError)).toBe(true);
    const paths = new Set(results.map((r) => r.data.path as string));
    expect(paths.size).toBe(5);
  });

  test("rejects path traversal in tool calls", async () => {
    const backend = new MemoryBackend();
    const { client } = await connectPair(backend);
    const res = parseResult(await client.callTool({ name: "read_file", arguments: { path: "../outside.txt" } }));
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("INVALID_PATH");
  });
});
