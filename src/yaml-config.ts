/**
 * Optional YAML configuration loader for self-hosted Node.js deployments.
 *
 * Non-secret settings live in `config.yaml` (committable to git / CaC);
 * secrets (DRIVE_CLIENT_SECRET, DRIVE_REFRESH_TOKEN, MCP_AUTH_TOKEN, etc.)
 * stay in environment variables or `.env`. Environment variables always win
 * over YAML values when both are set.
 */
import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { EnvRecord } from "./config.ts";
import { CloudDriveError } from "./types.ts";

const yamlConfigSchema = z
  .object({
    backend: z.enum(["gdrive", "graph", "memory"]).optional(),
    gdrive: z
      .object({
        rootFolderId: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
    graph: z
      .object({
        tenantId: z.string().min(1).optional(),
        driveId: z.string().min(1).optional(),
        rootPath: z.string().optional(),
      })
      .strict()
      .optional(),
    server: z
      .object({
        host: z.string().min(1).optional(),
        port: z.number().int().positive().max(65535).optional(),
        allowUnauthenticated: z.boolean().optional(),
        allowedOrigins: z.array(z.string().min(1)).optional(),
        maxHttpBodyBytes: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    overwriteWatch: z
      .object({
        mode: z.enum(["off", "log", "sidecar"]).optional(),
        scope: z.enum(["mcp", "all"]).optional(),
        intervalMs: z.number().int().positive().optional(),
        ttlMs: z.number().int().positive().optional(),
        nonMcpWindowMs: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type YamlConfig = z.infer<typeof yamlConfigSchema>;

export function loadYamlConfig(explicitPath?: string): YamlConfig {
  const path = explicitPath?.trim() || (existsSync("config.yaml") ? "config.yaml" : "");
  if (!path) return {};
  if (!existsSync(path)) {
    throw new CloudDriveError("CONFIG_ERROR", `Config file not found: ${path}`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch (err) {
    throw new CloudDriveError(
      "CONFIG_ERROR",
      `Failed to parse YAML config '${path}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (raw === null || raw === undefined) return {};
  const parsed = yamlConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new CloudDriveError("CONFIG_ERROR", `Invalid YAML config '${path}': ${issues}`);
  }
  return parsed.data;
}

/**
 * Merges non-secret YAML config into an env record where explicit env vars take precedence.
 */
export function mergeYamlWithEnv(yaml: YamlConfig, env: EnvRecord): EnvRecord {
  const merged: EnvRecord = { ...env };
  const setIfUnset = (key: string, value: string | number | boolean | undefined): void => {
    if (value === undefined) return;
    if (merged[key] !== undefined && merged[key] !== "") return;
    merged[key] = String(value);
  };

  setIfUnset("STORAGE_BACKEND", yaml.backend);
  setIfUnset("DRIVE_ROOT_FOLDER_ID", yaml.gdrive?.rootFolderId);
  setIfUnset("GRAPH_TENANT_ID", yaml.graph?.tenantId);
  setIfUnset("GRAPH_DRIVE_ID", yaml.graph?.driveId);
  setIfUnset("GRAPH_ROOT_PATH", yaml.graph?.rootPath);

  setIfUnset("HOST", yaml.server?.host);
  setIfUnset("PORT", yaml.server?.port);
  setIfUnset("ALLOW_UNAUTHENTICATED", yaml.server?.allowUnauthenticated);
  if (yaml.server?.allowedOrigins && yaml.server.allowedOrigins.length > 0) {
    setIfUnset("ALLOWED_ORIGINS", yaml.server.allowedOrigins.join(","));
  }
  setIfUnset("MAX_HTTP_BODY_BYTES", yaml.server?.maxHttpBodyBytes);

  setIfUnset("OVERWRITE_WATCH_MODE", yaml.overwriteWatch?.mode);
  setIfUnset("OVERWRITE_WATCH_SCOPE", yaml.overwriteWatch?.scope);
  setIfUnset("OVERWRITE_WATCH_INTERVAL_MS", yaml.overwriteWatch?.intervalMs);
  setIfUnset("OVERWRITE_WATCH_TTL_MS", yaml.overwriteWatch?.ttlMs);
  setIfUnset("OVERWRITE_WATCH_NON_MCP_WINDOW_MS", yaml.overwriteWatch?.nonMcpWindowMs);

  return merged;
}
