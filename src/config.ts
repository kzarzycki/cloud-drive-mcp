import { GoogleDriveBackend } from "./backends/gdrive.ts";
import { SharePointGraphBackend } from "./backends/graph.ts";
import { MemoryBackend } from "./backends/memory.ts";
import { CloudDriveError, type StorageBackend } from "./types.ts";

export type EnvRecord = Record<string, string | undefined>;

function requireEnv(env: EnvRecord, key: string): string {
  const val = env[key]?.trim();
  if (!val) throw new CloudDriveError("CONFIG_ERROR", `Missing required environment variable: ${key}`);
  return val;
}

export function createBackendFromEnv(env: EnvRecord): StorageBackend {
  const kind = (env.STORAGE_BACKEND ?? "memory").toLowerCase();
  if (kind === "memory") {
    return new MemoryBackend();
  }
  if (kind === "gdrive") {
    return new GoogleDriveBackend({
      rootFolderId: requireEnv(env, "DRIVE_ROOT_FOLDER_ID"),
      clientId: requireEnv(env, "DRIVE_CLIENT_ID"),
      clientSecret: requireEnv(env, "DRIVE_CLIENT_SECRET"),
      refreshToken: requireEnv(env, "DRIVE_REFRESH_TOKEN"),
    });
  }
  if (kind === "graph") {
    return new SharePointGraphBackend({
      tenantId: requireEnv(env, "GRAPH_TENANT_ID"),
      clientId: requireEnv(env, "GRAPH_CLIENT_ID"),
      clientSecret: requireEnv(env, "GRAPH_CLIENT_SECRET"),
      refreshToken: env.GRAPH_REFRESH_TOKEN?.trim() || undefined,
      driveId: requireEnv(env, "GRAPH_DRIVE_ID"),
      rootPath: env.GRAPH_ROOT_PATH ?? "",
    });
  }
  throw new CloudDriveError("CONFIG_ERROR", `Unsupported STORAGE_BACKEND: ${kind} (expected gdrive | graph | memory)`);
}
