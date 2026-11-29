import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test } from "vitest";
import { MemoryBackend } from "../src/backends/memory.ts";
import { buildServer, isMainModule } from "../src/server.ts";
import {
  CloudDriveError,
  constantTimeEqual,
  isOriginAllowed,
  normalizeRelativePath,
  PathValidationError,
  parseAllowedOrigins,
  validateMimeType,
} from "../src/types.ts";

async function connectPair(backend: MemoryBackend, maxWriteBytes?: number) {
  const server = buildServer({ backend, maxWriteBytes });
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

  test("rejects traversal, absolute paths, backslashes, control chars, and padded segments", () => {
    for (const bad of [
      "../secret.txt",
      "a/../../b",
      "/etc/passwd",
      "a\\b",
      "a//b",
      "",
      "a/\x00b",
      "a/\nb",
      "a/\rb",
      "a/\tb",
      "a/\x7fb",
      "a/ .. /b",
      " foo.md",
      "foo.md ",
    ]) {
      expect(() => normalizeRelativePath(bad)).toThrow(PathValidationError);
    }
  });
});

describe("Security helpers (MIME, constant-time token comparison, Origin)", () => {
  test("validateMimeType accepts RFC 6838 MIME types and rejects CRLF injection", () => {
    expect(validateMimeType("text/markdown")).toBe("text/markdown");
    expect(validateMimeType("application/vnd.custom+json")).toBe("application/vnd.custom+json");
    expect(() => validateMimeType("text/plain\r\nX-Injected: true")).toThrow(CloudDriveError);
    expect(() => validateMimeType("text/plain; charset=utf-8")).toThrow(CloudDriveError);
    expect(() => validateMimeType("invalid")).toThrow(CloudDriveError);
  });

  test("constantTimeEqual hashes inputs and compares in constant time", async () => {
    expect(await constantTimeEqual("secret-token", "secret-token")).toBe(true);
    expect(await constantTimeEqual("secret-token", "secret-tokeN")).toBe(false);
    expect(await constantTimeEqual("short", "much-longer-token")).toBe(false);
  });

  test("isOriginAllowed and parseAllowedOrigins enforce MCP Streamable HTTP Origin rules", () => {
    expect(parseAllowedOrigins(undefined)).toEqual([]);
    expect(parseAllowedOrigins(" https://a.test , https://b.test , ")).toEqual(["https://a.test", "https://b.test"]);
    expect(isOriginAllowed(undefined, "http://127.0.0.1:8787")).toBe(true);
    expect(isOriginAllowed("http://127.0.0.1:8787", "http://127.0.0.1:8787")).toBe(true);
    expect(isOriginAllowed("http://evil.test", "http://127.0.0.1:8787")).toBe(false);
    expect(isOriginAllowed("https://a.test", "http://127.0.0.1:8787", ["https://a.test"])).toBe(true);
    expect(isOriginAllowed("https://evil.test", "http://127.0.0.1:8787", ["https://a.test"])).toBe(false);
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

  test("enforces maxWriteBytes on write_file, patch_file, and append_event", async () => {
    const backend = new MemoryBackend({ initialFiles: { "small.txt": "hello world" } });
    const { client } = await connectPair(backend, 20);

    const writeTooBig = parseResult(
      await client.callTool({
        name: "write_file",
        arguments: { path: "big.txt", content: "x".repeat(25), expected_version: null },
      }),
    );
    expect(writeTooBig.isError).toBe(true);
    expect(writeTooBig.data.error).toBe("FILE_TOO_LARGE");

    const readSmall = parseResult(await client.callTool({ name: "read_file", arguments: { path: "small.txt" } }));
    const patchTooBig = parseResult(
      await client.callTool({
        name: "patch_file",
        arguments: {
          path: "small.txt",
          old_text: "world",
          new_text: "x".repeat(16),
          expected_version: readSmall.data.version,
        },
      }),
    );
    expect(patchTooBig.isError).toBe(true);
    expect(patchTooBig.data.error).toBe("FILE_TOO_LARGE");

    const eventTooBig = parseResult(
      await client.callTool({
        name: "append_event",
        arguments: { dir: "events", prefix: "agent", payload: "x".repeat(25) },
      }),
    );
    expect(eventTooBig.isError).toBe(true);
    expect(eventTooBig.data.error).toBe("FILE_TOO_LARGE");
  });

  test("rejects invalid mime_type with CRLF in write_file", async () => {
    const backend = new MemoryBackend();
    const { client } = await connectPair(backend);
    const res = await client.callTool({
      name: "write_file",
      arguments: {
        path: "note.txt",
        content: "hi",
        expected_version: null,
        mime_type: "text/plain\r\nX-Injected: yes",
      },
    });
    expect(res.isError).toBe(true);
  });

  test("patch_file verifies expected_version before checking old_text (returns CONFLICT, not PATCH_NOT_FOUND)", async () => {
    const backend = new MemoryBackend({ initialFiles: { "doc.md": "alpha beta\n" } });
    const { client } = await connectPair(backend);

    const v1 = parseResult(await client.callTool({ name: "read_file", arguments: { path: "doc.md" } })).data
      .version as string;

    // Concurrent edit removes "alpha"
    const updated = parseResult(
      await client.callTool({
        name: "write_file",
        arguments: { path: "doc.md", content: "gamma delta\n", expected_version: v1 },
      }),
    );
    expect(updated.isError).toBe(false);

    // Stale patch targeting removed "alpha" must return CONFLICT, not PATCH_NOT_FOUND
    const stalePatch = parseResult(
      await client.callTool({
        name: "patch_file",
        arguments: { path: "doc.md", old_text: "alpha", new_text: "omega", expected_version: v1 },
      }),
    );
    expect(stalePatch.isError).toBe(true);
    expect(stalePatch.data.error).toBe("CONFLICT");
    expect(stalePatch.data.current_version).toBe(updated.data.version);
  });

  test("rejects wildcard '*', empty, whitespace, and CRLF expected_version in tool schemas", async () => {
    const backend = new MemoryBackend({ initialFiles: { "doc.md": "hello" } });
    const { client } = await connectPair(backend);

    for (const badVersion of ["*", "", " ", "etag\r\nX-Injected: 1", "etag space"]) {
      const w = await client.callTool({
        name: "write_file",
        arguments: { path: "doc.md", content: "x", expected_version: badVersion },
      });
      expect(w.isError).toBe(true);

      const p = await client.callTool({
        name: "patch_file",
        arguments: { path: "doc.md", old_text: "hello", new_text: "hi", expected_version: badVersion },
      });
      expect(p.isError).toBe(true);

      const d = await client.callTool({
        name: "delete_file",
        arguments: { path: "doc.md", expected_version: badVersion },
      });
      expect(d.isError).toBe(true);
    }
  });

  test("isMainModule handles missing, nonexistent, and matching file paths", () => {
    expect(isMainModule(import.meta.url, undefined)).toBe(false);
    expect(isMainModule(import.meta.url, "/nonexistent/path/to/file.ts")).toBe(false);
    expect(isMainModule(import.meta.url, import.meta.filename)).toBe(true);
  });
});
