/**
 * Configurable blind-overwrite detector for Google Drive.
 *
 * Google Drive v3 ignores HTTP If-Match headers, so a non-MCP writer (such as
 * Google Drive for Desktop uploading an offline edit) can silently overwrite a
 * recent MCP write. Because Drive preserves the overwritten revision in history
 * and exposes a global `changes.list` cursor (1 API call per poll regardless of
 * folder size), this watcher detects when a recently-written file changes to a
 * new head revision whose content dropped the MCP edit's hunks.
 */
import { CloudDriveError, DEFAULT_MAX_WRITE_BYTES, type StorageBackend } from "./types.ts";

export type OverwriteWatchMode = "off" | "log" | "sidecar";
export type OverwriteWatchScope = "mcp" | "all";

export interface DriveWriteRecord {
  fileId: string;
  path: string;
  baseContent: string;
  mcpContent: string;
  mcpRevId: string;
}

export interface DriveRevisionInfo {
  id: string;
  modifiedTime?: string;
}

export interface DriveChangeItem {
  fileId: string;
  removed?: boolean;
  file?: {
    id: string;
    name?: string;
    mimeType?: string;
    headRevisionId?: string;
    trashed?: boolean;
  };
}

export interface DriveChangesPage {
  changes: DriveChangeItem[];
  nextPageToken?: string;
  newStartPageToken?: string;
}

export interface WatchableDriveBackend extends StorageBackend {
  setWriteListener(listener: ((record: DriveWriteRecord) => void) | null): void;
  getChangesStartPageToken(): Promise<string>;
  listChanges(pageToken: string): Promise<DriveChangesPage>;
  readByFileId(fileId: string, path: string, maxBytes?: number): Promise<{ content: string; headRevisionId: string }>;
  resolveRelativePathById?(fileId: string): Promise<string | null>;
  listRevisions?(fileId: string): Promise<DriveRevisionInfo[]>;
  readRevision?(fileId: string, revisionId: string, path: string, maxBytes?: number): Promise<string>;
}

export function isWatchableDriveBackend(backend: StorageBackend): backend is WatchableDriveBackend {
  const candidate = backend as Partial<WatchableDriveBackend>;
  return (
    typeof candidate.setWriteListener === "function" &&
    typeof candidate.getChangesStartPageToken === "function" &&
    typeof candidate.listChanges === "function" &&
    typeof candidate.readByFileId === "function"
  );
}

export function parseWatchMode(raw: string | undefined): OverwriteWatchMode {
  const normalized = (raw ?? "off").trim().toLowerCase();
  if (normalized === "" || normalized === "off" || normalized === "false" || normalized === "0") return "off";
  if (normalized === "log") return "log";
  if (normalized === "sidecar") return "sidecar";
  throw new CloudDriveError(
    "CONFIG_ERROR",
    `Unsupported OVERWRITE_WATCH_MODE '${raw}'. Expected one of: off, log, sidecar`,
  );
}

export function parseWatchScope(raw: string | undefined): OverwriteWatchScope {
  const normalized = (raw ?? "mcp").trim().toLowerCase();
  if (normalized === "" || normalized === "mcp") return "mcp";
  if (normalized === "all") return "all";
  throw new CloudDriveError("CONFIG_ERROR", `Unsupported OVERWRITE_WATCH_SCOPE '${raw}'. Expected one of: mcp, all`);
}

function lineCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/**
 * Pure 3-way blind-overwrite detector comparing:
 * - `baseContent` (R1: content before MCP wrote)
 * - `mcpContent` (R2: content MCP wrote)
 * - `currentContent` (R3: new head uploaded by a non-MCP writer)
 *
 * Returns true when R3 differs from R2 AND dropped every line-level addition
 * (or restored every pure line-level deletion) that MCP introduced in R1 -> R2.
 */
export function isBlindOverwrite(baseContent: string, mcpContent: string, currentContent: string): boolean {
  if (currentContent === mcpContent) return false;
  if (mcpContent === baseContent) return false;

  const base = lineCounts(baseContent);
  const mcp = lineCounts(mcpContent);
  const curr = lineCounts(currentContent);

  const added: Array<[string, number]> = [];
  const removed: Array<[string, number]> = [];

  for (const [line, mcpCount] of mcp) {
    const baseCount = base.get(line) ?? 0;
    if (mcpCount > baseCount) added.push([line, baseCount]);
  }
  for (const [line, baseCount] of base) {
    const mcpCount = mcp.get(line) ?? 0;
    if (mcpCount < baseCount) removed.push([line, baseCount]);
  }

  if (added.length > 0) {
    return added.every(([line, baseCount]) => (curr.get(line) ?? 0) <= baseCount);
  }
  if (removed.length > 0) {
    return removed.every(([line, baseCount]) => (curr.get(line) ?? 0) >= baseCount);
  }
  return false;
}

export function buildConflictSidecarPath(path: string, now = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const slash = path.lastIndexOf("/");
  const dir = slash === -1 ? "" : path.slice(0, slash + 1);
  const file = slash === -1 ? path : path.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  if (dot <= 0) {
    return `${dir}${file}.conflict-${stamp}`;
  }
  return `${dir}${file.slice(0, dot)}.conflict-${stamp}${file.slice(dot)}`;
}

export interface DetectedConflict {
  path: string;
  fileId: string;
  source: "mcp" | "non_mcp";
  mcpRevId: string;
  headRevId: string;
  detectedAt: string;
  sidecarPath?: string;
}

export interface OverwriteWatcherOptions {
  backend: WatchableDriveBackend;
  mode: OverwriteWatchMode;
  scope?: OverwriteWatchScope;
  intervalMs?: number;
  ttlMs?: number;
  nonMcpWindowMs?: number;
  maxEntries?: number;
  maxBytes?: number;
  logger?: (entry: Record<string, unknown>) => void;
  nowFn?: () => number;
}

interface WatchedEntry extends DriveWriteRecord {
  writtenAt: number;
  approxBytes: number;
}

const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 5_000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_NON_MCP_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const FOLDER_MIME = "application/vnd.google-apps.folder";
const GOOGLE_APPS_PREFIX = "application/vnd.google-apps.";

export class OverwriteWatcher {
  private readonly backend: WatchableDriveBackend;
  private readonly mode: OverwriteWatchMode;
  private readonly scope: OverwriteWatchScope;
  private readonly intervalMs: number;
  private readonly ttlMs: number;
  private readonly nonMcpWindowMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly logger: (entry: Record<string, unknown>) => void;
  private readonly nowFn: () => number;

  private readonly watched = new Map<string, WatchedEntry>();
  private readonly checkedNonMcpHeads = new Map<string, string>();
  private readonly conflicts: DetectedConflict[] = [];
  private totalBytes = 0;
  private pageToken: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(options: OverwriteWatcherOptions) {
    this.backend = options.backend;
    this.mode = options.mode;
    this.scope = options.scope ?? "mcp";
    this.intervalMs = Math.max(MIN_INTERVAL_MS, options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.nonMcpWindowMs = options.nonMcpWindowMs ?? DEFAULT_NON_MCP_WINDOW_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.logger = options.logger ?? ((entry) => console.warn(JSON.stringify(entry)));
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  getStatus(): {
    mode: OverwriteWatchMode;
    scope: OverwriteWatchScope;
    watchedFiles: number;
    detectedConflicts: number;
  } {
    return {
      mode: this.mode,
      scope: this.scope,
      watchedFiles: this.watched.size,
      detectedConflicts: this.conflicts.length,
    };
  }

  getConflicts(): readonly DetectedConflict[] {
    return this.conflicts;
  }

  recordWrite(record: DriveWriteRecord): void {
    if (this.mode === "off") return;
    const approxBytes = Buffer.byteLength(record.baseContent, "utf8") + Buffer.byteLength(record.mcpContent, "utf8");
    if (approxBytes > this.maxBytes) return;

    const existing = this.watched.get(record.fileId);
    if (existing) {
      this.totalBytes -= existing.approxBytes;
      this.watched.delete(record.fileId);
    }

    this.watched.set(record.fileId, {
      ...record,
      writtenAt: this.nowFn(),
      approxBytes,
    });
    this.totalBytes += approxBytes;
    this.enforceBounds();
  }

  private enforceBounds(): void {
    while (this.watched.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.watched.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.watched.get(oldestKey);
      if (oldest) this.totalBytes -= oldest.approxBytes;
      this.watched.delete(oldestKey);
    }
  }

  private evictExpired(): void {
    const cutoff = this.nowFn() - this.ttlMs;
    for (const [key, entry] of this.watched) {
      if (entry.writtenAt < cutoff) {
        this.totalBytes -= entry.approxBytes;
        this.watched.delete(key);
      }
    }
  }

  start(): void {
    if (this.mode === "off" || this.timer) return;
    this.backend.setWriteListener((rec) => this.recordWrite(rec));
    // Prime the Drive changes cursor before any MCP writes occur so the very first
    // write is covered even if overwritten seconds later.
    if (!this.pageToken) {
      void this.backend
        .getChangesStartPageToken()
        .then((token) => {
          if (!this.pageToken) this.pageToken = token;
        })
        .catch((err) => {
          this.logger({
            event: "overwrite_watch_init_error",
            message: err instanceof Error ? err.message : String(err),
          });
        });
    }
    this.timer = setInterval(() => {
      void this.pollOnce().catch((err) => {
        this.logger({
          event: "overwrite_watch_error",
          message: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.backend.setWriteListener(null);
  }

  private async recordDetectedConflict(
    source: "mcp" | "non_mcp",
    path: string,
    fileId: string,
    overwrittenRevId: string,
    headRevId: string,
    overwrittenContent: string,
  ): Promise<DetectedConflict> {
    const detectedAt = new Date(this.nowFn()).toISOString();
    const conflict: DetectedConflict = {
      path,
      fileId,
      source,
      mcpRevId: overwrittenRevId,
      headRevId,
      detectedAt,
    };

    if (this.mode === "sidecar") {
      const sidecarPath = buildConflictSidecarPath(path, new Date(this.nowFn()));
      await this.backend.create(sidecarPath, overwrittenContent);
      conflict.sidecarPath = sidecarPath;
    }

    this.conflicts.push(conflict);
    if (this.conflicts.length > 100) this.conflicts.shift();
    this.logger({
      event: "blind_overwrite_detected",
      ...conflict,
    });
    return conflict;
  }

  private async checkNonMcpChange(change: DriveChangeItem): Promise<DetectedConflict | null> {
    if (
      !this.backend.resolveRelativePathById ||
      !this.backend.listRevisions ||
      !this.backend.readRevision ||
      change.removed ||
      change.file?.trashed
    ) {
      return null;
    }
    const mime = change.file?.mimeType ?? "";
    if (mime === FOLDER_MIME || mime.startsWith(GOOGLE_APPS_PREFIX)) return null;

    const headRev = change.file?.headRevisionId;
    if (headRev && this.checkedNonMcpHeads.get(change.fileId) === headRev) return null;

    const relPath = await this.backend.resolveRelativePathById(change.fileId);
    if (!relPath || relPath.includes(".conflict-")) return null;

    const revisions = await this.backend.listRevisions(change.fileId);
    if (revisions.length < 3) return null;

    const r1 = revisions[revisions.length - 3];
    const r2 = revisions[revisions.length - 2];
    const r3 = revisions[revisions.length - 1];
    if (!r1 || !r2 || !r3) return null;

    if (this.checkedNonMcpHeads.get(change.fileId) === r3.id) return null;
    this.checkedNonMcpHeads.set(change.fileId, r3.id);
    if (this.checkedNonMcpHeads.size > 500) {
      const oldest = this.checkedNonMcpHeads.keys().next().value;
      if (oldest !== undefined) this.checkedNonMcpHeads.delete(oldest);
    }

    if (r2.modifiedTime && r3.modifiedTime) {
      const gapMs = Date.parse(r3.modifiedTime) - Date.parse(r2.modifiedTime);
      if (Number.isFinite(gapMs) && gapMs > this.nonMcpWindowMs) return null;
    }

    try {
      const [c1, c2, c3] = await Promise.all([
        this.backend.readRevision(change.fileId, r1.id, relPath, DEFAULT_MAX_WRITE_BYTES),
        this.backend.readRevision(change.fileId, r2.id, relPath, DEFAULT_MAX_WRITE_BYTES),
        this.backend.readRevision(change.fileId, r3.id, relPath, DEFAULT_MAX_WRITE_BYTES),
      ]);
      if (isBlindOverwrite(c1, c2, c3)) {
        return await this.recordDetectedConflict("non_mcp", relPath, change.fileId, r2.id, r3.id, c2);
      }
    } catch {
      // Binary or oversized files are skipped silently in all-scope mode.
    }
    return null;
  }

  async pollOnce(): Promise<DetectedConflict[]> {
    if (this.mode === "off" || this.polling) return [];
    this.polling = true;
    const newlyDetected: DetectedConflict[] = [];
    try {
      this.evictExpired();
      if (this.scope === "mcp" && this.watched.size === 0) {
        // Zero API calls when idle in mcp scope.
        return [];
      }

      if (!this.pageToken) {
        this.pageToken = await this.backend.getChangesStartPageToken();
      }

      let cursor: string | undefined = this.pageToken;
      while (cursor) {
        const page = await this.backend.listChanges(cursor);
        for (const change of page.changes) {
          const entry = this.watched.get(change.fileId);
          if (!entry) {
            if (this.scope === "all") {
              const nonMcpConflict = await this.checkNonMcpChange(change);
              if (nonMcpConflict) newlyDetected.push(nonMcpConflict);
            }
            continue;
          }
          if (change.removed || change.file?.trashed) {
            this.totalBytes -= entry.approxBytes;
            this.watched.delete(change.fileId);
            continue;
          }
          const changedHead = change.file?.headRevisionId;
          if (changedHead && changedHead === entry.mcpRevId) {
            continue;
          }

          const latest = await this.backend.readByFileId(change.fileId, entry.path, DEFAULT_MAX_WRITE_BYTES);
          if (latest.headRevisionId === entry.mcpRevId) {
            continue;
          }

          this.totalBytes -= entry.approxBytes;
          this.watched.delete(change.fileId);
          this.checkedNonMcpHeads.set(change.fileId, latest.headRevisionId);

          if (isBlindOverwrite(entry.baseContent, entry.mcpContent, latest.content)) {
            const conflict = await this.recordDetectedConflict(
              "mcp",
              entry.path,
              entry.fileId,
              entry.mcpRevId,
              latest.headRevisionId,
              entry.mcpContent,
            );
            newlyDetected.push(conflict);
          }
        }

        if (page.newStartPageToken) {
          this.pageToken = page.newStartPageToken;
        }
        cursor = page.nextPageToken;
      }
    } finally {
      this.polling = false;
    }
    return newlyDetected;
  }
}
