import {
  AlreadyExistsError,
  CloudDriveError,
  ConflictError,
  type FileMeta,
  inferMimeType,
  NotFoundError,
  normalizeRelativePath,
  OversizedFileError,
  PathValidationError,
  type ReadResult,
  type SearchMatch,
  type StorageBackend,
  type TreeEntry,
  validateExpectedVersion,
  validateMimeType,
} from "../types.ts";

const GRAPH_API = "https://graph.microsoft.com/v1.0";
const GRAPH_SIMPLE_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

function normalizeGraphPath(input: string, allowEmpty = false): string {
  const norm = normalizeRelativePath(input, allowEmpty);
  if (norm.includes(":")) {
    throw new PathValidationError(`Graph path must not contain ':': ${input}`);
  }
  return norm;
}

export interface SharePointGraphConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /** Either a delegated refresh token OR omit to use Entra ID client_credentials (Sites.Selected). */
  refreshToken?: string;
  /** Target Microsoft Graph drive ID (OneDrive or SharePoint Document Library). */
  driveId: string;
  /** Root folder path inside the drive, e.g. "Shared Documents/workspace" or "" for drive root. */
  rootPath: string;
  fetchFn?: typeof fetch;
}

interface GraphDriveItem {
  id: string;
  name: string;
  size?: number;
  lastModifiedDateTime?: string;
  eTag?: string;
  file?: { mimeType?: string };
  folder?: { childCount?: number };
}

/**
 * Microsoft Graph StorageBackend for OneDrive and SharePoint Document Libraries.
 *
 * Uses native Microsoft Graph server-side optimistic concurrency: every update
 * sends `If-Match: <eTag>` and converts HTTP 412 Precondition Failed into
 * `ConflictError`.
 */
export class SharePointGraphBackend implements StorageBackend {
  private readonly cfg: SharePointGraphConfig;
  private readonly fetchFn: typeof fetch;
  private readonly rootPrefix: string;
  private accessToken: string | null = null;
  private tokenExpiresAt = 0;
  private tokenPromise: Promise<string> | null = null;

  constructor(cfg: SharePointGraphConfig) {
    if (!cfg.driveId) throw new CloudDriveError("CONFIG_ERROR", "GRAPH_DRIVE_ID is required");
    this.cfg = cfg;
    this.fetchFn = cfg.fetchFn ?? fetch;
    this.rootPrefix = normalizeGraphPath(cfg.rootPath, true);
  }

  normalizeLockKey(path: string): string {
    return path.toLowerCase();
  }

  private fullDrivePath(relPath: string): string {
    if (!relPath) return this.rootPrefix;
    return this.rootPrefix ? `${this.rootPrefix}/${relPath}` : relPath;
  }

  private itemUrl(relPath: string, suffix = ""): string {
    const drive = encodeURIComponent(this.cfg.driveId);
    const full = this.fullDrivePath(relPath);
    if (!full) {
      return `${GRAPH_API}/drives/${drive}/root${suffix}`;
    }
    const encodedPath = full
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    return `${GRAPH_API}/drives/${drive}/root:/${encodedPath}:${suffix}`;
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
    const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(this.cfg.tenantId)}/oauth2/v2.0/token`;
    const body = this.cfg.refreshToken
      ? new URLSearchParams({
          client_id: this.cfg.clientId,
          client_secret: this.cfg.clientSecret,
          refresh_token: this.cfg.refreshToken,
          grant_type: "refresh_token",
          scope: "https://graph.microsoft.com/Files.ReadWrite.All offline_access",
        })
      : new URLSearchParams({
          client_id: this.cfg.clientId,
          client_secret: this.cfg.clientSecret,
          grant_type: "client_credentials",
          scope: "https://graph.microsoft.com/.default",
        });

    const res = await this.fetchFn(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!res.ok) {
      throw new CloudDriveError("AUTH_ERROR", `Microsoft Graph token request failed (${res.status})`);
    }
    const data = (await res.json()) as { access_token: string; expires_in?: number };
    this.accessToken = data.access_token;
    this.tokenExpiresAt = now + (data.expires_in ?? 3600) * 1000;
    return this.accessToken;
  }

  private async graphFetch(url: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getAccessToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return this.fetchFn(url, { ...init, headers });
  }

  private toMeta(path: string, item: GraphDriveItem): FileMeta {
    if (!item.eTag) {
      throw new CloudDriveError("UPSTREAM_ERROR", `Graph item missing eTag for ${path}`, { path });
    }
    return {
      id: item.id,
      path,
      size: item.size ?? 0,
      modifiedAt: item.lastModifiedDateTime ?? new Date().toISOString(),
      mimeType: item.file?.mimeType ?? inferMimeType(path),
      version: item.eTag,
    };
  }

  async list(dirPath: string, depth: number): Promise<TreeEntry[]> {
    const base = normalizeGraphPath(dirPath, true);
    const entries: TreeEntry[] = [];

    const walk = async (rel: string, remainingDepth: number): Promise<void> => {
      if (remainingDepth <= 0) return;
      let nextUrl: string | undefined = this.itemUrl(rel, "/children?$top=200");
      while (nextUrl) {
        const res = await this.graphFetch(nextUrl);
        if (res.status === 404) throw new NotFoundError(rel || "/");
        if (!res.ok) {
          throw new CloudDriveError("UPSTREAM_ERROR", `Graph list failed (${res.status})`);
        }
        const data = (await res.json()) as { value?: GraphDriveItem[]; "@odata.nextLink"?: string };
        for (const item of data.value ?? []) {
          const childPath = rel ? `${rel}/${item.name}` : item.name;
          if (item.folder) {
            entries.push({ path: childPath, type: "folder", modifiedAt: item.lastModifiedDateTime });
            if (remainingDepth > 1) {
              await walk(childPath, remainingDepth - 1);
            }
          } else {
            entries.push({
              path: childPath,
              type: "file",
              size: item.size,
              modifiedAt: item.lastModifiedDateTime,
            });
          }
        }
        nextUrl = data["@odata.nextLink"];
      }
    };

    await walk(base, depth);
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  async search(query: string, dirPath = ""): Promise<SearchMatch[]> {
    const base = normalizeGraphPath(dirPath, true);
    const needle = query.toLowerCase();
    const entries = await this.list(base, 5);
    return entries
      .filter((e) => e.type === "file" && e.path.toLowerCase().includes(needle))
      .map((e) => ({ path: e.path, modifiedAt: e.modifiedAt ?? "", size: e.size ?? 0 }));
  }

  async read(rawPath: string, maxBytes = 2 * 1024 * 1024): Promise<ReadResult> {
    const path = normalizeGraphPath(rawPath);
    const metaRes = await this.graphFetch(this.itemUrl(path));
    if (metaRes.status === 404) throw new NotFoundError(path);
    if (!metaRes.ok) throw new CloudDriveError("UPSTREAM_ERROR", `Graph metadata read failed (${metaRes.status})`);
    const item = (await metaRes.json()) as GraphDriveItem;
    if (item.folder) throw new NotFoundError(path);
    if ((item.size ?? 0) > maxBytes) throw new OversizedFileError(path, item.size ?? 0, maxBytes);
    const meta = this.toMeta(path, item);

    const contentRes = await this.graphFetch(this.itemUrl(path, "/content"));
    if (!contentRes.ok) throw new CloudDriveError("UPSTREAM_ERROR", `Graph content read failed (${contentRes.status})`);
    const contentEtag = contentRes.headers.get("etag");
    if (contentEtag && contentEtag !== meta.version) {
      throw new ConflictError(path, meta.version, contentEtag);
    }
    const content = await contentRes.text();
    const actualSize = new TextEncoder().encode(content).byteLength;
    if (actualSize > maxBytes) throw new OversizedFileError(path, actualSize, maxBytes);
    return { meta, content };
  }

  async create(rawPath: string, content: string, mimeType?: string): Promise<FileMeta> {
    const path = normalizeGraphPath(rawPath);
    const resolvedMime = validateMimeType(mimeType ?? inferMimeType(path));
    const byteLength = new TextEncoder().encode(content).byteLength;
    if (byteLength > GRAPH_SIMPLE_UPLOAD_MAX_BYTES) {
      throw new OversizedFileError(path, byteLength, GRAPH_SIMPLE_UPLOAD_MAX_BYTES);
    }

    const existingRes = await this.graphFetch(this.itemUrl(path));
    if (existingRes.ok) {
      const existing = (await existingRes.json()) as GraphDriveItem;
      throw new AlreadyExistsError(path, existing.eTag);
    }
    if (existingRes.status !== 404) {
      throw new CloudDriveError("UPSTREAM_ERROR", `Graph create pre-check failed (${existingRes.status})`, {
        status: existingRes.status,
      });
    }

    const res = await this.graphFetch(`${this.itemUrl(path, "/content")}?@microsoft.graph.conflictBehavior=fail`, {
      method: "PUT",
      headers: {
        "Content-Type": `${resolvedMime}; charset=UTF-8`,
        "If-None-Match": "*",
      },
      body: content,
    });
    if (res.status === 409 || res.status === 412) throw new AlreadyExistsError(path);
    if (!res.ok) throw new CloudDriveError("UPSTREAM_ERROR", `Graph create failed (${res.status})`);
    const created = (await res.json()) as GraphDriveItem;
    return this.toMeta(path, created);
  }

  async update(rawPath: string, content: string, expectedVersion: string): Promise<FileMeta> {
    const path = normalizeGraphPath(rawPath);
    validateExpectedVersion(expectedVersion);
    const byteLength = new TextEncoder().encode(content).byteLength;
    if (byteLength > GRAPH_SIMPLE_UPLOAD_MAX_BYTES) {
      throw new OversizedFileError(path, byteLength, GRAPH_SIMPLE_UPLOAD_MAX_BYTES);
    }
    const res = await this.graphFetch(this.itemUrl(path, "/content"), {
      method: "PUT",
      headers: {
        "Content-Type": `${inferMimeType(path)}; charset=UTF-8`,
        "If-Match": expectedVersion,
      },
      body: content,
    });
    if (res.status === 404) throw new NotFoundError(path);
    if (res.status === 412 || res.status === 409) {
      const latest = await this.read(path).catch(() => null);
      throw new ConflictError(path, expectedVersion, latest?.meta.version ?? "unknown", latest?.content);
    }
    if (!res.ok) throw new CloudDriveError("UPSTREAM_ERROR", `Graph update failed (${res.status})`);
    const updated = (await res.json()) as GraphDriveItem;
    return this.toMeta(path, updated);
  }

  async trash(rawPath: string, expectedVersion: string): Promise<void> {
    const path = normalizeGraphPath(rawPath);
    validateExpectedVersion(expectedVersion);
    const res = await this.graphFetch(this.itemUrl(path), {
      method: "DELETE",
      headers: { "If-Match": expectedVersion },
    });
    if (res.status === 404) throw new NotFoundError(path);
    if (res.status === 412 || res.status === 409) {
      const latest = await this.read(path).catch(() => null);
      throw new ConflictError(path, expectedVersion, latest?.meta.version ?? "unknown", latest?.content);
    }
    if (!res.ok && res.status !== 204) {
      throw new CloudDriveError("UPSTREAM_ERROR", `Graph delete failed (${res.status})`);
    }
  }
}
