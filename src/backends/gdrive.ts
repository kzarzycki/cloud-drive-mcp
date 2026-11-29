import { KeyedMutex } from "../lock.ts";
import {
  AlreadyExistsError,
  CloudDriveError,
  ConflictError,
  DEFAULT_MAX_READ_BYTES,
  DEFAULT_MAX_WRITE_BYTES,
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
  validateMimeType,
} from "../types.ts";
import type { DriveChangesPage, DriveRevisionInfo, DriveWriteRecord, WatchableDriveBackend } from "../watcher.ts";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const GOOGLE_APPS_MIME_PREFIX = "application/vnd.google-apps.";

function extractCasHash(version: string): string {
  const idx = version.lastIndexOf(":");
  return idx === -1 ? version : version.slice(idx + 1);
}

function decodeUtf8Strict(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CloudDriveError("UNSUPPORTED_FILE_TYPE", `File '${path}' is not valid UTF-8 text`, { path });
  }
}

export interface GoogleDriveConfig {
  rootFolderId: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  fetchFn?: typeof fetch;
}

interface DriveFileResource {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  headRevisionId?: string;
}

function escapeDriveQueryValue(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Google Drive v3 StorageBackend jailed to a single rootFolderId.
 *
 * Google Drive v3 ignores HTTP If-Match headers and bumps its numeric `version`
 * on background metadata touches. This backend uses `${headRevisionId}:${sha256}`
 * as an opaque CAS token and verifies it inside the server's per-path lock right
 * before uploading new bytes.
 */
export class GoogleDriveBackend implements StorageBackend, WatchableDriveBackend {
  private readonly cfg: GoogleDriveConfig;
  private readonly fetchFn: typeof fetch;
  private readonly folderMutex = new KeyedMutex();
  private accessToken: string | null = null;
  private tokenExpiresAt = 0;
  private tokenPromise: Promise<string> | null = null;
  private writeListener: ((record: DriveWriteRecord) => void) | null = null;

  constructor(cfg: GoogleDriveConfig) {
    if (!cfg.rootFolderId) throw new CloudDriveError("CONFIG_ERROR", "DRIVE_ROOT_FOLDER_ID is required");
    this.cfg = cfg;
    this.fetchFn = cfg.fetchFn ?? fetch;
  }

  setWriteListener(listener: ((record: DriveWriteRecord) => void) | null): void {
    this.writeListener = listener;
  }

  async getChangesStartPageToken(): Promise<string> {
    const params = new URLSearchParams({ supportsAllDrives: "true" });
    const res = await this.apiRequest(`${DRIVE_API}/changes/startPageToken?${params}`);
    const data = (await res.json()) as { startPageToken?: string };
    if (!data.startPageToken) {
      throw new CloudDriveError("UPSTREAM_ERROR", "Google Drive did not return startPageToken");
    }
    return data.startPageToken;
  }

  async listChanges(pageToken: string): Promise<DriveChangesPage> {
    const params = new URLSearchParams({
      pageToken,
      includeRemoved: "true",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
      fields: "newStartPageToken,nextPageToken,changes(fileId,removed,file(id,name,mimeType,headRevisionId,trashed))",
    });
    const res = await this.apiRequest(`${DRIVE_API}/changes?${params}`);
    const data = (await res.json()) as Partial<DriveChangesPage>;
    return {
      changes: data.changes ?? [],
      nextPageToken: data.nextPageToken,
      newStartPageToken: data.newStartPageToken,
    };
  }

  async readByFileId(
    fileId: string,
    path: string,
    maxBytes = DEFAULT_MAX_WRITE_BYTES,
  ): Promise<{ content: string; headRevisionId: string }> {
    const params = new URLSearchParams({
      fields: "id,name,mimeType,size,modifiedTime,headRevisionId",
      supportsAllDrives: "true",
    });
    const res = await this.apiRequest(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?${params}`);
    const resource = (await res.json()) as DriveFileResource;
    const content = await this.downloadContent(resource, path, maxBytes);
    return { content, headRevisionId: resource.headRevisionId ?? "rev0" };
  }

  async resolveRelativePathById(fileId: string): Promise<string | null> {
    const segments: string[] = [];
    let currentId = fileId;
    for (let depth = 0; depth < 32; depth++) {
      if (currentId === this.cfg.rootFolderId) {
        return segments.length > 0 ? segments.reverse().join("/") : null;
      }
      const params = new URLSearchParams({
        fields: "id,name,parents,trashed",
        supportsAllDrives: "true",
      });
      const res = await this.apiRequest(`${DRIVE_API}/files/${encodeURIComponent(currentId)}?${params}`);
      const item = (await res.json()) as { id: string; name?: string; parents?: string[]; trashed?: boolean };
      if (item.trashed || !item.name || !item.parents?.length) return null;
      segments.push(item.name);
      const nextParent = item.parents[0];
      if (!nextParent) return null;
      currentId = nextParent;
    }
    return null;
  }

  async listRevisions(fileId: string): Promise<DriveRevisionInfo[]> {
    const params = new URLSearchParams({
      fields: "revisions(id,modifiedTime)",
      pageSize: "100",
    });
    const res = await this.apiRequest(`${DRIVE_API}/files/${encodeURIComponent(fileId)}/revisions?${params}`);
    const data = (await res.json()) as { revisions?: DriveRevisionInfo[] };
    return data.revisions ?? [];
  }

  async readRevision(
    fileId: string,
    revisionId: string,
    path: string,
    maxBytes = DEFAULT_MAX_WRITE_BYTES,
  ): Promise<string> {
    const params = new URLSearchParams({ alt: "media" });
    const res = await this.apiRequest(
      `${DRIVE_API}/files/${encodeURIComponent(fileId)}/revisions/${encodeURIComponent(revisionId)}?${params}`,
    );
    if (!res.body) return "";
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new OversizedFileError(path, totalBytes, maxBytes);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return decodeUtf8Strict(merged, path);
  }

  versionMatches(currentVersion: string, expectedVersion: string): boolean {
    if (currentVersion === expectedVersion) return true;
    return extractCasHash(currentVersion) === extractCasHash(expectedVersion);
  }

  private async getAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.accessToken && now < this.tokenExpiresAt - 5 * 60_000) {
      return this.accessToken;
    }
    if (this.tokenPromise) {
      return this.tokenPromise;
    }
    this.tokenPromise = this.refreshAccessToken().finally(() => {
      this.tokenPromise = null;
    });
    return this.tokenPromise;
  }

  private async refreshAccessToken(): Promise<string> {
    const now = Date.now();
    const body = new URLSearchParams({
      client_id: this.cfg.clientId,
      client_secret: this.cfg.clientSecret,
      refresh_token: this.cfg.refreshToken,
      grant_type: "refresh_token",
    });
    const res = await this.fetchFn(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!res.ok) {
      throw new CloudDriveError("AUTH_ERROR", `Google OAuth token refresh failed (${res.status})`);
    }
    const data = (await res.json()) as { access_token: string; expires_in?: number };
    this.accessToken = data.access_token;
    this.tokenExpiresAt = now + (data.expires_in ?? 3600) * 1000;
    return this.accessToken;
  }

  private async apiRequest(url: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getAccessToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const res = await this.fetchFn(url, { ...init, headers });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error(`Google Drive API ${res.status}: ${detail.slice(0, 500)}`);
      throw new CloudDriveError("UPSTREAM_ERROR", `Google Drive API request failed (${res.status})`, {
        status: res.status,
      });
    }
    return res;
  }

  private async findChild(parentId: string, name: string): Promise<DriveFileResource | null> {
    const q = `'${escapeDriveQueryValue(parentId)}' in parents and name = '${escapeDriveQueryValue(name)}' and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: "files(id,name,mimeType,size,modifiedTime,headRevisionId)",
      pageSize: "2",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    });
    const res = await this.apiRequest(`${DRIVE_API}/files?${params}`);
    const data = (await res.json()) as { files?: DriveFileResource[] };
    const files = data.files ?? [];
    if (files.length > 1) {
      throw new CloudDriveError(
        "DUPLICATE_NAME",
        `Duplicate Drive entries named '${name}' found under parent '${parentId}'`,
        { parent_id: parentId, name, count: files.length },
      );
    }
    return files[0] ?? null;
  }

  private async listChildren(parentId: string): Promise<DriveFileResource[]> {
    const q = `'${escapeDriveQueryValue(parentId)}' in parents and trashed = false`;
    const out: DriveFileResource[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        q,
        fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime,headRevisionId)",
        pageSize: "200",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const res = await this.apiRequest(`${DRIVE_API}/files?${params}`);
      const data = (await res.json()) as { files?: DriveFileResource[]; nextPageToken?: string };
      if (data.files) out.push(...data.files);
      pageToken = data.nextPageToken;
    } while (pageToken);
    return out;
  }

  private async resolvePath(relPath: string): Promise<DriveFileResource | null> {
    if (!relPath) {
      return { id: this.cfg.rootFolderId, name: "", mimeType: FOLDER_MIME };
    }
    let parentId = this.cfg.rootFolderId;
    let current: DriveFileResource | null = null;
    for (const segment of relPath.split("/")) {
      current = await this.findChild(parentId, segment);
      if (!current) return null;
      parentId = current.id;
    }
    return current;
  }

  private async ensureFolderPath(segments: string[]): Promise<string> {
    let parentId = this.cfg.rootFolderId;
    for (const segment of segments) {
      parentId = await this.folderMutex.runExclusive(`${parentId}/${segment}`, async () => {
        const existing = await this.findChild(parentId, segment);
        if (existing) {
          if (existing.mimeType !== FOLDER_MIME) {
            throw new CloudDriveError("NOT_A_FOLDER", `Path segment '${segment}' is a file, not a folder`);
          }
          return existing.id;
        }
        const res = await this.apiRequest(`${DRIVE_API}/files?fields=id&supportsAllDrives=true`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: segment, mimeType: FOLDER_MIME, parents: [parentId] }),
        });
        const created = (await res.json()) as { id: string };
        return created.id;
      });
    }
    return parentId;
  }

  private async downloadContent(item: DriveFileResource, path: string, maxBytes: number): Promise<string> {
    if (item.mimeType.startsWith(GOOGLE_APPS_MIME_PREFIX)) {
      throw new CloudDriveError(
        "UNSUPPORTED_FILE_TYPE",
        `Google Workspace native file '${path}' (${item.mimeType}) is not supported`,
        { path, mime_type: item.mimeType },
      );
    }
    const declaredSize = item.size ? Number(item.size) : 0;
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
      throw new OversizedFileError(path, declaredSize, maxBytes);
    }
    const res = await this.apiRequest(
      `${DRIVE_API}/files/${encodeURIComponent(item.id)}?alt=media&supportsAllDrives=true`,
    );
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new OversizedFileError(path, buf.byteLength, maxBytes);
      }
      return decodeUtf8Strict(buf, path);
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new OversizedFileError(path, totalBytes, maxBytes);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return decodeUtf8Strict(merged, path);
  }

  private async toFileMeta(path: string, resource: DriveFileResource, content: string): Promise<FileMeta> {
    const hash = await sha256Hex(content);
    const rev = resource.headRevisionId ?? "rev0";
    return {
      id: resource.id,
      path,
      size: Number(resource.size ?? new TextEncoder().encode(content).byteLength),
      modifiedAt: resource.modifiedTime ?? new Date().toISOString(),
      mimeType: resource.mimeType,
      version: `${rev}:${hash}`,
    };
  }

  async list(dirPath: string, depth: number): Promise<TreeEntry[]> {
    const base = normalizeRelativePath(dirPath, true);
    const start = await this.resolvePath(base);
    if (!start) throw new NotFoundError(base || "/");
    if (start.mimeType !== FOLDER_MIME) {
      throw new CloudDriveError("NOT_A_FOLDER", `Not a folder: ${base}`);
    }

    const entries: TreeEntry[] = [];
    const walk = async (folderId: string, prefix: string, remainingDepth: number): Promise<void> => {
      if (remainingDepth <= 0) return;
      const children = await this.listChildren(folderId);
      for (const child of children) {
        const childPath = prefix ? `${prefix}/${child.name}` : child.name;
        if (child.mimeType === FOLDER_MIME) {
          entries.push({ path: childPath, type: "folder", modifiedAt: child.modifiedTime });
          if (remainingDepth > 1) {
            await walk(child.id, childPath, remainingDepth - 1);
          }
        } else {
          entries.push({
            path: childPath,
            type: "file",
            size: child.size ? Number(child.size) : undefined,
            modifiedAt: child.modifiedTime,
          });
        }
      }
    };

    await walk(start.id, base, depth);
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  async search(query: string, dirPath = ""): Promise<SearchMatch[]> {
    const base = normalizeRelativePath(dirPath, true);
    const needle = query.toLowerCase();
    const entries = await this.list(base, 5);
    const matches: SearchMatch[] = [];
    for (const entry of entries) {
      if (entry.type !== "file") continue;
      if (entry.path.toLowerCase().includes(needle)) {
        matches.push({
          path: entry.path,
          modifiedAt: entry.modifiedAt ?? "",
          size: entry.size ?? 0,
        });
      }
    }
    return matches;
  }

  async read(rawPath: string, maxBytes = DEFAULT_MAX_READ_BYTES): Promise<ReadResult> {
    const path = normalizeRelativePath(rawPath);
    const item = await this.resolvePath(path);
    if (!item || item.mimeType === FOLDER_MIME) throw new NotFoundError(path);
    const content = await this.downloadContent(item, path, maxBytes);
    const meta = await this.toFileMeta(path, item, content);
    return { meta, content };
  }

  async create(rawPath: string, content: string, mimeType?: string): Promise<FileMeta> {
    const path = normalizeRelativePath(rawPath);
    const resolvedMime = validateMimeType(mimeType ?? inferMimeType(path));
    const existing = await this.resolvePath(path);
    if (existing) {
      let currentVersion: string | undefined;
      if (existing.mimeType !== FOLDER_MIME) {
        const curContent = await this.downloadContent(existing, path, DEFAULT_MAX_WRITE_BYTES);
        currentVersion = (await this.toFileMeta(path, existing, curContent)).version;
      }
      throw new AlreadyExistsError(path, currentVersion);
    }

    const parts = path.split("/");
    const fileName = parts.pop() as string;
    const parentId = await this.ensureFolderPath(parts);

    const boundary = `cloud-drive-mcp-${crypto.randomUUID()}`;
    const metadata = JSON.stringify({ name: fileName, parents: [parentId], mimeType: resolvedMime });
    const multipartBody = [
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      metadata,
      `--${boundary}`,
      `Content-Type: ${resolvedMime}; charset=UTF-8`,
      "",
      content,
      `--${boundary}--`,
      "",
    ].join("\r\n");

    const params = new URLSearchParams({
      uploadType: "multipart",
      fields: "id,name,mimeType,size,modifiedTime,headRevisionId",
      supportsAllDrives: "true",
    });
    const res = await this.apiRequest(`${DRIVE_UPLOAD_API}/files?${params}`, {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body: multipartBody,
    });
    const created = (await res.json()) as DriveFileResource;
    return this.toFileMeta(path, created, content);
  }

  async update(rawPath: string, content: string, expectedVersion: string): Promise<FileMeta> {
    const path = normalizeRelativePath(rawPath);
    const item = await this.resolvePath(path);
    if (!item || item.mimeType === FOLDER_MIME) throw new NotFoundError(path);

    const currentContent = await this.downloadContent(item, path, DEFAULT_MAX_WRITE_BYTES);
    const currentMeta = await this.toFileMeta(path, item, currentContent);

    if (!this.versionMatches(currentMeta.version, expectedVersion)) {
      throw new ConflictError(path, expectedVersion, currentMeta.version, currentContent);
    }

    const params = new URLSearchParams({
      uploadType: "media",
      fields: "id,name,mimeType,size,modifiedTime,headRevisionId",
      supportsAllDrives: "true",
    });
    const contentType = item.mimeType ? validateMimeType(item.mimeType) : inferMimeType(path);
    const res = await this.apiRequest(`${DRIVE_UPLOAD_API}/files/${encodeURIComponent(item.id)}?${params}`, {
      method: "PATCH",
      headers: { "Content-Type": `${contentType}; charset=UTF-8` },
      body: content,
    });
    const updated = (await res.json()) as DriveFileResource;
    this.writeListener?.({
      fileId: updated.id,
      path,
      baseContent: currentContent,
      mcpContent: content,
      mcpRevId: updated.headRevisionId ?? "rev0",
    });
    return this.toFileMeta(path, updated, content);
  }

  async trash(rawPath: string, expectedVersion: string): Promise<void> {
    const path = normalizeRelativePath(rawPath);
    const item = await this.resolvePath(path);
    if (!item || item.mimeType === FOLDER_MIME) throw new NotFoundError(path);

    const currentContent = await this.downloadContent(item, path, DEFAULT_MAX_WRITE_BYTES);
    const currentMeta = await this.toFileMeta(path, item, currentContent);

    if (!this.versionMatches(currentMeta.version, expectedVersion)) {
      throw new ConflictError(path, expectedVersion, currentMeta.version, currentContent);
    }

    await this.apiRequest(`${DRIVE_API}/files/${encodeURIComponent(item.id)}?supportsAllDrives=true`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trashed: true }),
    });
  }
}
