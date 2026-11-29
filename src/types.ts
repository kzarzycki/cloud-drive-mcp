export interface FileMeta {
  id: string;
  path: string;
  size: number;
  modifiedAt: string;
  mimeType: string;
  version: string;
}

export interface TreeEntry {
  path: string;
  type: "file" | "folder";
  size?: number;
  modifiedAt?: string;
}

export interface SearchMatch {
  path: string;
  modifiedAt: string;
  size: number;
  snippet?: string;
}

export interface ReadResult {
  meta: FileMeta;
  content: string;
}

export interface StorageBackend {
  list(dirPath: string, depth: number): Promise<TreeEntry[]>;
  search(query: string, dirPath?: string): Promise<SearchMatch[]>;
  read(path: string, maxBytes?: number): Promise<ReadResult>;
  create(path: string, content: string, mimeType?: string): Promise<FileMeta>;
  update(path: string, content: string, expectedVersion: string): Promise<FileMeta>;
  trash(path: string, expectedVersion: string): Promise<void>;
}

export class CloudDriveError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.details = details;
  }
}

export class PathValidationError extends CloudDriveError {
  constructor(message: string) {
    super("INVALID_PATH", message);
  }
}

export class NotFoundError extends CloudDriveError {
  constructor(path: string) {
    super("NOT_FOUND", `File or folder not found: ${path}`, { path });
  }
}

export class AlreadyExistsError extends CloudDriveError {
  constructor(path: string, currentVersion?: string) {
    super("ALREADY_EXISTS", `File already exists: ${path}`, {
      path,
      ...(currentVersion ? { current_version: currentVersion } : {}),
    });
  }
}

export class ConflictError extends CloudDriveError {
  constructor(path: string, expectedVersion: string, currentVersion: string, currentContent?: string) {
    super("CONFLICT", `Version mismatch on ${path}: expected ${expectedVersion}, current is ${currentVersion}`, {
      path,
      expected_version: expectedVersion,
      current_version: currentVersion,
      ...(currentContent !== undefined ? { current_content: currentContent } : {}),
    });
  }
}

export class OversizedFileError extends CloudDriveError {
  constructor(path: string, size: number, maxBytes: number) {
    super("FILE_TOO_LARGE", `File ${path} is ${size} bytes (limit ${maxBytes} bytes)`, {
      path,
      size,
      max_bytes: maxBytes,
    });
  }
}

/**
 * Strictly normalizes a relative path inside the jailed root folder.
 * Rejects path traversal (".."), leading/trailing slashes, backslashes, and control chars.
 */
export function normalizeRelativePath(input: string, allowEmpty = false): string {
  if (input.includes("\0") || input.includes("\\")) {
    throw new PathValidationError(`Path contains forbidden characters: ${input}`);
  }
  const trimmed = input.trim();
  if (trimmed === "" || trimmed === "." || trimmed === "/") {
    if (allowEmpty) return "";
    throw new PathValidationError("Path must not be empty");
  }
  if (trimmed.startsWith("/")) {
    throw new PathValidationError(`Absolute paths are not allowed: ${input}`);
  }
  const segments = trimmed.split("/");
  const clean: string[] = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") {
      throw new PathValidationError(`Invalid empty or '.' segment in path: ${input}`);
    }
    if (seg === "..") {
      throw new PathValidationError(`Path traversal ('..') is not allowed: ${input}`);
    }
    clean.push(seg);
  }
  return clean.join("/");
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function inferMimeType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "application/yaml";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  return "text/plain";
}
