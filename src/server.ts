#!/usr/bin/env node
/**
 * cloud-drive-mcp: Scoped, version-checked MCP server for Google Drive, OneDrive, and SharePoint.
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MemoryBackend } from "./backends/memory.ts";
import { createBackendFromEnv } from "./config.ts";
import { KeyedMutex } from "./lock.ts";
import {
  CloudDriveError,
  ConflictError,
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_MAX_WRITE_BYTES,
  isValidExpectedVersion,
  MIME_TYPE_REGEX,
  normalizeRelativePath,
  OversizedFileError,
  type StorageBackend,
} from "./types.ts";

const expectedVersionSchema = z
  .string()
  .min(1)
  .refine(
    isValidExpectedVersion,
    "Invalid expected_version token: must not be '*' or contain whitespace/control characters",
  );

export interface BuildServerOptions {
  backend?: StorageBackend;
  mutex?: KeyedMutex;
  maxReadBytes?: number;
  maxWriteBytes?: number;
}

function assertWriteSize(path: string, content: string, maxWriteBytes: number): void {
  const size = new TextEncoder().encode(content).byteLength;
  if (size > maxWriteBytes) {
    throw new OversizedFileError(path, size, maxWriteBytes);
  }
}

function okJson(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errJson(err: unknown) {
  if (err instanceof CloudDriveError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ error: err.code, message: err.message, ...(err.details ?? {}) }, null, 2),
        },
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ error: "INTERNAL_ERROR", message }, null, 2) }],
  };
}

export function buildServer(options: BuildServerOptions = {}): McpServer {
  const backend: StorageBackend = options.backend ?? new MemoryBackend();
  const mutex = options.mutex ?? new KeyedMutex();
  const maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const maxWriteBytes = options.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES;

  const server = new McpServer({ name: "cloud-drive-mcp", version: "0.1.0" });

  server.registerTool(
    "list_tree",
    {
      description: "List files and folders under a relative path inside the jailed workspace root.",
      inputSchema: {
        path: z.string().default("").describe("Relative directory path (empty string for root)."),
        depth: z.number().int().min(1).max(5).default(2).describe("Traversal depth (1-5)."),
      },
    },
    async ({ path, depth }) => {
      try {
        const entries = await backend.list(path, depth);
        return okJson({ path: normalizeRelativePath(path, true), entries });
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    "search_files",
    {
      description:
        "Search for files inside the jailed workspace root by path/filename (Google Drive and Microsoft Graph backends match file paths only; the in-memory test backend also matches content).",
      inputSchema: {
        query: z.string().min(1).describe("Case-insensitive search query."),
        path: z.string().default("").describe("Optional relative folder prefix to scope the search."),
      },
    },
    async ({ query, path }) => {
      try {
        const matches = await backend.search(query, path);
        return okJson({ query, path: normalizeRelativePath(path, true), matches });
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    "read_file",
    {
      description: "Read a UTF-8 text file and return its content along with its optimistic concurrency version token.",
      inputSchema: {
        path: z.string().min(1).describe("Relative file path inside the workspace root."),
        max_bytes: z
          .number()
          .int()
          .min(1)
          .max(10 * 1024 * 1024)
          .optional()
          .describe("Optional byte limit."),
      },
    },
    async ({ path, max_bytes }) => {
      try {
        const res = await backend.read(path, max_bytes ?? maxReadBytes);
        return okJson({
          path: res.meta.path,
          version: res.meta.version,
          size: res.meta.size,
          modified_at: res.meta.modifiedAt,
          mime_type: res.meta.mimeType,
          content: res.content,
        });
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    "write_file",
    {
      description:
        "Create or atomically overwrite a file with optimistic concurrency. Pass expected_version: null to create a new file (fails if it already exists), or the version returned by read_file to update (fails with CONFLICT if modified concurrently).",
      inputSchema: {
        path: z.string().min(1).describe("Relative file path inside the workspace root."),
        content: z.string().describe("Full UTF-8 file content."),
        expected_version: expectedVersionSchema
          .nullable()
          .describe("Version token from read_file, or null to create only if absent."),
        mime_type: z
          .string()
          .regex(MIME_TYPE_REGEX, "Invalid RFC 6838 MIME type")
          .optional()
          .describe("Optional MIME type when creating a new file."),
      },
    },
    async ({ path, content, expected_version, mime_type }) => {
      try {
        const normPath = normalizeRelativePath(path);
        assertWriteSize(normPath, content, maxWriteBytes);
        const lockKey = backend.normalizeLockKey ? backend.normalizeLockKey(normPath) : normPath;
        const meta = await mutex.runExclusive(lockKey, async () => {
          if (expected_version === null) {
            return backend.create(normPath, content, mime_type);
          }
          return backend.update(normPath, content, expected_version);
        });
        return okJson({
          path: meta.path,
          version: meta.version,
          size: meta.size,
          modified_at: meta.modifiedAt,
        });
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    "patch_file",
    {
      description:
        "Replace a unique substring inside a file under per-path serialization and optimistic concurrency. Fails if expected_version is stale or if old_text does not match exactly once.",
      inputSchema: {
        path: z.string().min(1).describe("Relative file path inside the workspace root."),
        old_text: z.string().min(1).describe("Exact text to replace (must occur exactly once)."),
        new_text: z.string().describe("Replacement text."),
        expected_version: expectedVersionSchema.describe("Version token from read_file."),
      },
    },
    async ({ path, old_text, new_text, expected_version }) => {
      try {
        const normPath = normalizeRelativePath(path);
        assertWriteSize(normPath, new_text, maxWriteBytes);
        const lockKey = backend.normalizeLockKey ? backend.normalizeLockKey(normPath) : normPath;
        const meta = await mutex.runExclusive(lockKey, async () => {
          const current = await backend.read(normPath, maxReadBytes);
          const versionOk = backend.versionMatches
            ? backend.versionMatches(current.meta.version, expected_version)
            : current.meta.version === expected_version;
          if (!versionOk) {
            throw new ConflictError(normPath, expected_version, current.meta.version, current.content);
          }
          const firstIdx = current.content.indexOf(old_text);
          if (firstIdx === -1) {
            throw new CloudDriveError("PATCH_NOT_FOUND", `old_text not found in ${normPath}`, {
              path: normPath,
              current_version: current.meta.version,
            });
          }
          if (current.content.indexOf(old_text, firstIdx + 1) !== -1) {
            throw new CloudDriveError("PATCH_AMBIGUOUS", `old_text occurs multiple times in ${normPath}`, {
              path: normPath,
            });
          }
          const updatedContent =
            current.content.slice(0, firstIdx) + new_text + current.content.slice(firstIdx + old_text.length);
          assertWriteSize(normPath, updatedContent, maxWriteBytes);
          return backend.update(normPath, updatedContent, expected_version);
        });
        return okJson({
          path: meta.path,
          version: meta.version,
          size: meta.size,
          modified_at: meta.modifiedAt,
        });
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    "append_event",
    {
      description:
        "Write an immutable, uniquely named event file inside dir (<utc>-<prefix>-<rand6>.<ext>) for contention-free multi-agent logging.",
      inputSchema: {
        dir: z.string().min(1).describe("Relative folder path for events."),
        prefix: z
          .string()
          .min(1)
          .max(40)
          .regex(/^[a-zA-Z0-9_-]+$/)
          .describe("Alphanumeric/dash/underscore writer prefix."),
        payload: z.string().describe("Event content (JSON or Markdown)."),
        ext: z.enum(["json", "md", "txt"]).default("json").describe("File extension."),
      },
    },
    async ({ dir, prefix, payload, ext }) => {
      try {
        const normDir = normalizeRelativePath(dir);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const rand = crypto.randomUUID().slice(0, 6);
        const filePath = `${normDir}/${stamp}-${prefix}-${rand}.${ext}`;
        assertWriteSize(filePath, payload, maxWriteBytes);
        const meta = await backend.create(filePath, payload);
        return okJson({
          path: meta.path,
          version: meta.version,
          modified_at: meta.modifiedAt,
        });
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    "delete_file",
    {
      description: "Move a file to Trash after verifying expected_version (never permanently deletes).",
      inputSchema: {
        path: z.string().min(1).describe("Relative file path inside the workspace root."),
        expected_version: expectedVersionSchema.describe("Version token from read_file."),
      },
    },
    async ({ path, expected_version }) => {
      try {
        const normPath = normalizeRelativePath(path);
        const lockKey = backend.normalizeLockKey ? backend.normalizeLockKey(normPath) : normPath;
        await mutex.runExclusive(lockKey, async () => {
          await backend.trash(normPath, expected_version);
        });
        return okJson({ path: normPath, trashed: true });
      } catch (err) {
        return errJson(err);
      }
    },
  );

  return server;
}

export async function main(): Promise<void> {
  const backend = createBackendFromEnv(process.env);
  await buildServer({ backend }).connect(new StdioServerTransport());
}

export function isMainModule(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return metaUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  void main();
}
