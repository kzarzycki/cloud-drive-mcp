import { describe, expect, it } from "vitest";
import { MemoryBackend } from "../src/backends/memory.ts";
import {
  buildConflictSidecarPath,
  type DriveChangesPage,
  type DriveWriteRecord,
  isBlindOverwrite,
  OverwriteWatcher,
  parseWatchMode,
  type WatchableDriveBackend,
} from "../src/watcher.ts";

class FakeWatchableBackend extends MemoryBackend implements WatchableDriveBackend {
  private listener: ((rec: DriveWriteRecord) => void) | null = null;
  startTokenCalls = 0;
  listChangesCalls = 0;
  pendingChanges: DriveChangesPage[] = [];
  fileHeads = new Map<string, { content: string; headRevisionId: string }>();

  setWriteListener(listener: ((record: DriveWriteRecord) => void) | null): void {
    this.listener = listener;
  }

  emitWrite(record: DriveWriteRecord): void {
    this.listener?.(record);
  }

  async getChangesStartPageToken(): Promise<string> {
    this.startTokenCalls += 1;
    return "tok-1";
  }

  async listChanges(_pageToken: string): Promise<DriveChangesPage> {
    this.listChangesCalls += 1;
    return this.pendingChanges.shift() ?? { changes: [], newStartPageToken: "tok-2" };
  }

  async readByFileId(fileId: string): Promise<{ content: string; headRevisionId: string }> {
    const head = this.fileHeads.get(fileId);
    if (!head) throw new Error(`Missing fake head for ${fileId}`);
    return head;
  }
}

describe("parseWatchMode", () => {
  it("accepts off, log, sidecar and rejects invalid values", () => {
    expect(parseWatchMode(undefined)).toBe("off");
    expect(parseWatchMode("off")).toBe("off");
    expect(parseWatchMode("log")).toBe("log");
    expect(parseWatchMode("SIDECAR")).toBe("sidecar");
    expect(() => parseWatchMode("invalid")).toThrow(/Unsupported OVERWRITE_WATCH_MODE/);
  });
});

describe("isBlindOverwrite", () => {
  it("detects when a non-MCP upload drops MCP additions back to base", () => {
    const base = "# Notes\n- line 1\n- line 2\n";
    const mcp = "# Notes\n- line 1\n- line 2\n- added by agent\n";
    const desktopOverwrite = "# Notes\n- line 1\n- line 2\n- added by human offline\n";
    expect(isBlindOverwrite(base, mcp, desktopOverwrite)).toBe(true);
  });

  it("does not flag a normal sequential edit that preserves MCP changes", () => {
    const base = "# Notes\n- line 1\n";
    const mcp = "# Notes\n- line 1\n- added by agent\n";
    const sequential = "# Notes\n- line 1\n- added by agent\n- follow-up by human\n";
    expect(isBlindOverwrite(base, mcp, sequential)).toBe(false);
  });

  it("does not flag identical content (metadata-only revision bump)", () => {
    const base = "a\n";
    const mcp = "a\nb\n";
    expect(isBlindOverwrite(base, mcp, mcp)).toBe(false);
  });

  it("detects when a pure deletion by MCP is clobbered by a stale copy", () => {
    const base = "keep\nremove-me\n";
    const mcp = "keep\n";
    const stale = "keep\nremove-me\nextra\n";
    expect(isBlindOverwrite(base, mcp, stale)).toBe(true);
  });
});

describe("buildConflictSidecarPath", () => {
  it("inserts conflict timestamp before extension", () => {
    const d = new Date("2026-11-29T19:00:00.000Z");
    expect(buildConflictSidecarPath("notes/status.md", d)).toBe("notes/status.conflict-20261129T190000Z.md");
    expect(buildConflictSidecarPath("README", d)).toBe("README.conflict-20261129T190000Z");
  });
});

describe("OverwriteWatcher", () => {
  it("makes zero API calls when idle and one global changes.list call when watching", async () => {
    const backend = new FakeWatchableBackend();
    const logs: Record<string, unknown>[] = [];
    const watcher = new OverwriteWatcher({
      backend,
      mode: "log",
      logger: (e) => logs.push(e),
    });

    await watcher.pollOnce();
    expect(backend.listChangesCalls).toBe(0);

    watcher.recordWrite({
      fileId: "f1",
      path: "a.md",
      baseContent: "v1\n",
      mcpContent: "v1\nagent\n",
      mcpRevId: "r2",
    });
    watcher.recordWrite({
      fileId: "f2",
      path: "b.md",
      baseContent: "v1\n",
      mcpContent: "v1\nagent\n",
      mcpRevId: "r2",
    });

    await watcher.pollOnce();
    expect(backend.listChangesCalls).toBe(1);
    expect(logs).toHaveLength(0);
  });

  it("writes a conflict sidecar preserving MCP content on blind overwrite", async () => {
    const backend = new FakeWatchableBackend();
    const logs: Record<string, unknown>[] = [];
    const now = new Date("2026-11-29T19:15:00.000Z").getTime();
    const watcher = new OverwriteWatcher({
      backend,
      mode: "sidecar",
      logger: (e) => logs.push(e),
      nowFn: () => now,
    });

    watcher.recordWrite({
      fileId: "file-1",
      path: "projects/notes.md",
      baseContent: "line 1\n",
      mcpContent: "line 1\nagent edit\n",
      mcpRevId: "rev-2",
    });

    backend.pendingChanges.push({
      changes: [{ fileId: "file-1", file: { id: "file-1", headRevisionId: "rev-3" } }],
      newStartPageToken: "tok-2",
    });
    backend.fileHeads.set("file-1", {
      content: "line 1\noffline human edit\n",
      headRevisionId: "rev-3",
    });

    const detected = await watcher.pollOnce();
    expect(detected).toHaveLength(1);
    expect(detected[0]?.sidecarPath).toBe("projects/notes.conflict-20261129T191500Z.md");
    expect(logs[0]?.event).toBe("blind_overwrite_detected");
    expect(watcher.getStatus().detectedConflicts).toBe(1);

    const saved = await backend.read("projects/notes.conflict-20261129T191500Z.md");
    expect(saved.content).toBe("line 1\nagent edit\n");
  });

  it("does not create a sidecar for a normal sequential human edit", async () => {
    const backend = new FakeWatchableBackend();
    const watcher = new OverwriteWatcher({ backend, mode: "sidecar", logger: () => {} });

    watcher.recordWrite({
      fileId: "file-2",
      path: "notes.md",
      baseContent: "line 1\n",
      mcpContent: "line 1\nagent edit\n",
      mcpRevId: "rev-2",
    });

    backend.pendingChanges.push({
      changes: [{ fileId: "file-2", file: { id: "file-2", headRevisionId: "rev-3" } }],
      newStartPageToken: "tok-2",
    });
    backend.fileHeads.set("file-2", {
      content: "line 1\nagent edit\nhuman follow-up\n",
      headRevisionId: "rev-3",
    });

    const detected = await watcher.pollOnce();
    expect(detected).toHaveLength(0);
    expect(watcher.getStatus().detectedConflicts).toBe(0);
  });
});
