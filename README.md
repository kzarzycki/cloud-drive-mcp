# cloud-drive-mcp

Scoped, version-checked **Streamable HTTP** (and `stdio`) Model Context Protocol server for **Google Drive**, **OneDrive**, and **SharePoint**.

## Why

Cloud drive sync clients (Google Drive for Desktop, OneDrive) and raw Drive API calls are unsafe for concurrent AI agents:

- **Silent overwrites:** Google Drive v3 ignores HTTP `If-Match` headers and overwrites concurrent edits silently with no conflict copy.
- **Over-broad OAuth access:** Generic Drive MCP servers expose your entire Drive instead of one workspace folder.
- **Expiring OAuth tokens in cloud VMs:** Cloud agent sandboxes that inject static proxy headers cannot refresh 1-hour OAuth access tokens.

`cloud-drive-mcp` puts a thin, root-jailed server in front of your cloud folder:

- **Strict root-folder jail:** Every path is relative to one configured folder ID/path; `..` and absolute paths are rejected.
- **Per-path write lock + optimistic concurrency:** Every `write_file`, `patch_file`, and `delete_file` requires `expected_version` (using `headRevisionId:sha256` on Google Drive and native `If-Match: <eTag>` on Microsoft Graph).
- **Contention-free logging:** `append_event` writes immutable, uniquely named event files.
- **Trash-only deletes:** `delete_file` moves files to Trash after verifying `expected_version`.
- **Two interchangeable backends:** Switch between Google Drive (`STORAGE_BACKEND=gdrive`) and Microsoft OneDrive / SharePoint (`STORAGE_BACKEND=graph`) via environment variables.

## Tools

| Tool | Purpose |
|---|---|
| `list_tree` | List files and folders under a relative path (`depth` 1–5). |
| `search_files` | Case-insensitive filename/path search scoped to the jailed workspace root. |
| `read_file` | Read UTF-8 text and return `{ content, version, size, modified_at }`. |
| `write_file` | Create (`expected_version: null`) or compare-and-swap overwrite under per-path lock. |
| `patch_file` | Replace a unique substring under per-path lock + `expected_version`. |
| `append_event` | Write an immutable `<dir>/<utc>-<prefix>-<rand6>.<ext>` event file. |
| `delete_file` | Move a file to Trash after verifying `expected_version`. |

## Quickstart (local)

```bash
npm install
npm test
npm run typecheck
npm run check
```

Run over `stdio` (defaults to `STORAGE_BACKEND=memory` when unset):

```bash
STORAGE_BACKEND=gdrive \
DRIVE_ROOT_FOLDER_ID=... \
DRIVE_CLIENT_ID=... \
DRIVE_CLIENT_SECRET=... \
DRIVE_REFRESH_TOKEN=... \
node src/server.ts
```

## Deploying (self-hosted, privacy-first)

Run `cloud-drive-mcp` directly on your own server (Docker / Node 24) behind **Tailscale Serve** or direct **Let's Encrypt TLS** (e.g. Caddy) so no third-party edge proxy sits in your plaintext data path:

```bash
docker build -t cloud-drive-mcp .
docker run -d --name cloud-drive-mcp \
  -p 127.0.0.1:8787:8787 \
  --env-file .env \
  cloud-drive-mcp
```

Or directly with Node 24:

```bash
HOST=127.0.0.1 PORT=8787 MCP_AUTH_TOKEN=... npm run start:http
```

The MCP endpoint is `/mcp` and health check is `/health`.

## Optional: Cloudflare Workers + Durable Objects

If you prefer a serverless deployment and are comfortable with Cloudflare terminating TLS and holding the OAuth refresh token, a Worker + Durable Object entrypoint (`src/worker.ts`) is included:

1. Copy `wrangler.jsonc.example` to `wrangler.jsonc` and set your route/custom domain.
2. Front the Worker with **Cloudflare Access** or set `MCP_AUTH_TOKEN` via `wrangler secret put MCP_AUTH_TOKEN`.
3. Set backend secrets via `wrangler secret put` (see `.env.example`).
4. Deploy with `wrangler deploy`.

## Desktop & Mobile Note

Laptops and phones continue syncing the same cloud folder directly (e.g. Google Drive for Desktop, OneDrive, or FolderSync on Android). On macOS, pin the synced folder to **Available offline** (Drive for Desktop) or **Always keep on this device** (OneDrive) so Apple FileProvider does not leave remotely edited files as dataless placeholders.

## License

MIT
