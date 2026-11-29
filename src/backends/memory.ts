import {
  AlreadyExistsError,
  ConflictError,
  type FileMeta,
  inferMimeType,
  NotFoundError,
  normalizeRelativePath,
  OversizedFileError,
  type ReadResult,
  type SearchMatch,
  type StorageBackend,
  sha256Hex,
  type TreeEntry,
} from "../types.ts";

interface StoredFile {
  id: string;
  path: string;
  content: string;
  mimeType: string;
  modifiedAt: string;
  rev: number;
  version: string;
}

/**
 * In-memory StorageBackend for unit tests, local smoke checks, and deterministic
 * concurrency testing. Supports optional write delay to exercise locking races.
 */
export class MemoryBackend implements StorageBackend {
  private readonly files = new Map<string, StoredFile>();
  private readonly trashed = new Map<string, StoredFile>();
  private nextId = 1;
  private readonly writeDelayMs: number;

  constructor(options?: { initialFiles?: Record<string, string>; writeDelayMs?: number }) {
    this.writeDelayMs = options?.writeDelayMs ?? 0;
    if (options?.initialFiles) {
      for (const [rawPath, content] of Object.entries(options.initialFiles)) {
        const path = normalizeRelativePath(rawPath);
        const now = new Date().toISOString();
        this.files.set(path, {
          id: `mem-${this.nextId++}`,
          path,
          content,
          mimeType: inferMimeType(path),
          modifiedAt: now,
          rev: 1,
          version: `1:init`,
        });
      }
    }
  }

  private async computeVersion(rev: number, content: string): Promise<string> {
    const hash = await sha256Hex(content);
    return `${rev}:${hash}`;
  }

  private toMeta(f: StoredFile): FileMeta {
    return {
      id: f.id,
      path: f.path,
      size: new TextEncoder().encode(f.content).byteLength,
      modifiedAt: f.modifiedAt,
      mimeType: f.mimeType,
      version: f.version,
    };
  }

  private async maybeDelay(): Promise<void> {
    if (this.writeDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.writeDelayMs));
    }
  }

  async list(dirPath: string, depth: number): Promise<TreeEntry[]> {
    const base = normalizeRelativePath(dirPath, true);
    const prefix = base ? `${base}/` : "";
    const entries = new Map<string, TreeEntry>();

    for (const file of this.files.values()) {
      if (prefix && !file.path.startsWith(prefix)) continue;
      const rel = prefix ? file.path.slice(prefix.length) : file.path;
      const parts = rel.split("/");
      if (parts.length <= depth) {
        entries.set(file.path, {
          path: file.path,
          type: "file",
          size: new TextEncoder().encode(file.content).byteLength,
          modifiedAt: file.modifiedAt,
        });
      }
      const maxDirDepth = Math.min(parts.length - 1, depth);
      for (let i = 1; i <= maxDirDepth; i++) {
        const folderRel = parts.slice(0, i).join("/");
        const folderPath = prefix ? `${prefix}${folderRel}` : folderRel;
        if (!entries.has(folderPath)) {
          entries.set(folderPath, { path: folderPath, type: "folder" });
        }
      }
    }

    return Array.from(entries.values()).sort((a, b) => a.path.localeCompare(b.path));
  }

  async search(query: string, dirPath = ""): Promise<SearchMatch[]> {
    const base = normalizeRelativePath(dirPath, true);
    const prefix = base ? `${base}/` : "";
    const needle = query.toLowerCase();
    const matches: SearchMatch[] = [];

    for (const file of this.files.values()) {
      if (prefix && !file.path.startsWith(prefix)) continue;
      const inPath = file.path.toLowerCase().includes(needle);
      const idx = file.content.toLowerCase().indexOf(needle);
      if (!inPath && idx === -1) continue;
      const snippet =
        idx !== -1
          ? file.content.slice(Math.max(0, idx - 40), Math.min(file.content.length, idx + query.length + 80))
          : undefined;
      matches.push({
        path: file.path,
        modifiedAt: file.modifiedAt,
        size: new TextEncoder().encode(file.content).byteLength,
        ...(snippet ? { snippet } : {}),
      });
    }

    return matches.sort((a, b) => a.path.localeCompare(b.path));
  }

  async read(rawPath: string, maxBytes = 2 * 1024 * 1024): Promise<ReadResult> {
    const path = normalizeRelativePath(rawPath);
    const file = this.files.get(path);
    if (!file) throw new NotFoundError(path);
    if (file.version.endsWith(":init")) {
      file.version = await this.computeVersion(file.rev, file.content);
    }
    const size = new TextEncoder().encode(file.content).byteLength;
    if (size > maxBytes) throw new OversizedFileError(path, size, maxBytes);
    return { meta: this.toMeta(file), content: file.content };
  }

  async create(rawPath: string, content: string, mimeType?: string): Promise<FileMeta> {
    const path = normalizeRelativePath(rawPath);
    await this.maybeDelay();
    const existing = this.files.get(path);
    if (existing) {
      if (existing.version.endsWith(":init")) {
        existing.version = await this.computeVersion(existing.rev, existing.content);
      }
      throw new AlreadyExistsError(path, existing.version);
    }
    const rev = 1;
    const version = await this.computeVersion(rev, content);
    const stored: StoredFile = {
      id: `mem-${this.nextId++}`,
      path,
      content,
      mimeType: mimeType ?? inferMimeType(path),
      modifiedAt: new Date().toISOString(),
      rev,
      version,
    };
    this.files.set(path, stored);
    return this.toMeta(stored);
  }

  async update(rawPath: string, content: string, expectedVersion: string): Promise<FileMeta> {
    const path = normalizeRelativePath(rawPath);
    await this.maybeDelay();
    const file = this.files.get(path);
    if (!file) throw new NotFoundError(path);
    if (file.version.endsWith(":init")) {
      file.version = await this.computeVersion(file.rev, file.content);
    }
    if (file.version !== expectedVersion) {
      throw new ConflictError(path, expectedVersion, file.version, file.content);
    }
    const nextRev = file.rev + 1;
    const nextVersion = await this.computeVersion(nextRev, content);
    file.rev = nextRev;
    file.content = content;
    file.modifiedAt = new Date().toISOString();
    file.version = nextVersion;
    return this.toMeta(file);
  }

  async trash(rawPath: string, expectedVersion: string): Promise<void> {
    const path = normalizeRelativePath(rawPath);
    await this.maybeDelay();
    const file = this.files.get(path);
    if (!file) throw new NotFoundError(path);
    if (file.version.endsWith(":init")) {
      file.version = await this.computeVersion(file.rev, file.content);
    }
    if (file.version !== expectedVersion) {
      throw new ConflictError(path, expectedVersion, file.version, file.content);
    }
    this.files.delete(path);
    this.trashed.set(path, file);
  }

  isTrashed(rawPath: string): boolean {
    return this.trashed.has(normalizeRelativePath(rawPath));
  }
}
