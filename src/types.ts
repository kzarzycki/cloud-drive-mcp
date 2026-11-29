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
  versionMatches?(currentVersion: string, expectedVersion: string): boolean;
  normalizeLockKey?(path: string): string;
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

export const DEFAULT_MAX_READ_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_WRITE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_HTTP_BODY_BYTES = 5 * 1024 * 1024;

/** Strict RFC 6838 MIME type (`type/subtype`, no parameters or control characters). */
export const MIME_TYPE_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,126}\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]{0,126}$/;

/**
 * Validates a MIME type against RFC 6838 and rejects control characters / header injection.
 */
export function validateMimeType(mimeType: string): string {
  if (!MIME_TYPE_REGEX.test(mimeType)) {
    throw new CloudDriveError("INVALID_MIME_TYPE", `Invalid MIME type: ${mimeType}`);
  }
  return mimeType;
}

/**
 * Validates an optimistic concurrency version token.
 * Rejects wildcard "*", empty strings, whitespace, and ASCII control characters (CRLF).
 */
export function isValidExpectedVersion(version: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejecting ASCII control chars
  return version.length > 0 && version !== "*" && !/[\s\x00-\x1f\x7f]/.test(version);
}

export function validateExpectedVersion(version: string): string {
  if (!isValidExpectedVersion(version)) {
    throw new CloudDriveError(
      "INVALID_VERSION",
      "Invalid expected_version token: must be non-empty, not '*', and contain no whitespace or control characters",
    );
  }
  return version;
}

/**
 * Strictly normalizes a relative path inside the jailed root folder.
 * Rejects path traversal (".."), leading/trailing slashes, backslashes,
 * ASCII control characters (\x00-\x1f, \x7f), and leading/trailing whitespace on segments.
 */
export function normalizeRelativePath(input: string, allowEmpty = false): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejecting ASCII control chars
  if (/[\x00-\x1f\x7f\\]/.test(input)) {
    throw new PathValidationError(`Path contains forbidden characters: ${input}`);
  }
  if (input === "" || input === "." || input === "/") {
    if (allowEmpty) return "";
    throw new PathValidationError("Path must not be empty");
  }
  if (input.startsWith("/")) {
    throw new PathValidationError(`Absolute paths are not allowed: ${input}`);
  }
  const segments = input.split("/");
  const clean: string[] = [];
  for (const seg of segments) {
    if (seg !== seg.trim()) {
      throw new PathValidationError(`Path segment must not have leading or trailing whitespace: ${input}`);
    }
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

/**
 * Constant-time string equality via SHA-256 pre-hashing so input length is not leaked.
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

export function parseAllowedOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Validates the HTTP Origin header per the MCP Streamable HTTP specification.
 * Requests without an Origin header (non-browser clients) are allowed.
 * When an Origin header is present, it must match either the explicit allowlist
 * (if configured) or the request's own origin (same-origin).
 */
export function isOriginAllowed(
  origin: string | null | undefined,
  requestOrigin: string,
  allowedOrigins?: readonly string[],
): boolean {
  if (!origin) return true;
  if (allowedOrigins && allowedOrigins.length > 0) {
    return allowedOrigins.includes(origin);
  }
  return origin === requestOrigin;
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
