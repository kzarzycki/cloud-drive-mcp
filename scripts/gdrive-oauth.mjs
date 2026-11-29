#!/usr/bin/env node
/**
 * Interactive Google Drive OAuth helper for cloud-drive-mcp.
 * Exchanges a Google OAuth Desktop client for a Drive-only refresh token
 * and writes a mode-0600 `.env` file (never prints secrets to stdout).
 *
 * Usage:
 *   node scripts/gdrive-oauth.mjs [path/to/client_secret.json] [--manual] [--out .env]
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";

const PORT = 53683;
const REDIRECT_URI = `http://127.0.0.1:${PORT}/callback`;
const SCOPE = "https://www.googleapis.com/auth/drive";

function extractFolderId(input) {
  const trimmed = input.trim();
  const match = trimmed.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : trimmed;
}

async function main() {
  const args = process.argv.slice(2);
  const manual = args.includes("--manual");
  const outIdx = args.indexOf("--out");
  const outPath = outIdx !== -1 && args[outIdx + 1] ? args[outIdx + 1] : ".env";
  const jsonPath = args.find((a, i) => !a.startsWith("-") && i !== outIdx + 1);

  if (existsSync(outPath)) {
    console.error(`Refusing to overwrite existing ${outPath}. Remove it or pass --out <file>.`);
    process.exit(1);
  }

  let clientId;
  let clientSecret;
  if (jsonPath) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(jsonPath, "utf8"));
    } catch {
      console.error("Failed to read or parse OAuth client JSON file.");
      process.exit(1);
    }
    const cfg = raw.installed ?? raw.web ?? raw;
    clientId = String(cfg.client_id ?? "").trim();
    clientSecret = String(cfg.client_secret ?? "").trim();
  } else {
    const rl = createInterface({ input: stdin, output: stdout });
    clientId = (await rl.question("Google OAuth Desktop Client ID: ")).trim();
    clientSecret = (await rl.question("Google OAuth Desktop Client Secret: ")).trim();
    rl.close();
  }

  if (!clientId || !clientSecret) {
    console.error("Both Client ID and Client Secret are required.");
    process.exit(1);
  }

  const rlFolder = createInterface({ input: stdin, output: stdout });
  const folderInput = await rlFolder.question("Google Drive root folder ID or folder URL: ");
  rlFolder.close();
  const rootFolderId = extractFolderId(folderInput);
  if (!rootFolderId) {
    console.error("A root folder ID is required (open your folder in Drive and copy the ID after /folders/).");
    process.exit(1);
  }

  const state = randomUUID();
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", SCOPE);
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent");
  authUrl.searchParams.set("state", state);

  let code;
  if (manual) {
    console.log("\nOpen this URL in your browser and approve access:\n");
    console.log(authUrl.toString());
    console.log("\nAfter approving, copy the full redirected http://127.0.0.1:53683/callback?... URL from the address bar.");
    const rl = createInterface({ input: stdin, output: stdout });
    const pasted = (await rl.question("Paste redirected URL: ")).trim();
    rl.close();
    const url = new URL(pasted);
    if (url.searchParams.get("state") !== state) throw new Error("OAuth state mismatch");
    const err = url.searchParams.get("error");
    if (err) throw new Error(`OAuth error: ${err}`);
    code = url.searchParams.get("code");
  } else {
    code = await new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
        if (url.pathname !== "/callback") {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        if (url.searchParams.get("state") !== state) {
          res.writeHead(400);
          res.end("State mismatch");
          server.close();
          reject(new Error("OAuth state mismatch"));
          return;
        }
        const err = url.searchParams.get("error");
        if (err) {
          res.writeHead(400);
          res.end(`OAuth error: ${err}`);
          server.close();
          reject(new Error(`OAuth error: ${err}`));
          return;
        }
        const authCode = url.searchParams.get("code");
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("Authorization received. You can close this tab.");
        server.close();
        resolve(authCode);
      });
      server.listen(PORT, "127.0.0.1", () => {
        console.log("\nOpen this URL in your browser and approve access:\n");
        console.log(authUrl.toString());
        console.log(`\nWaiting for callback on 127.0.0.1:${PORT} ...`);
      });
    });
  }

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code,
      grant_type: "authorization_code",
      redirect_uri: REDIRECT_URI,
    }),
  });

  if (!tokenRes.ok) {
    console.error(`Token exchange failed: HTTP ${tokenRes.status}`);
    process.exit(1);
  }
  const data = await tokenRes.json();
  if (!data.refresh_token) {
    console.error("No refresh_token returned. Revoke prior app consent in your Google Account and retry.");
    process.exit(1);
  }

  const authToken = randomBytes(32).toString("hex");
  const envContent = [
    "STORAGE_BACKEND=gdrive",
    `DRIVE_ROOT_FOLDER_ID=${rootFolderId}`,
    `DRIVE_CLIENT_ID=${clientId}`,
    `DRIVE_CLIENT_SECRET=${clientSecret}`,
    `DRIVE_REFRESH_TOKEN=${data.refresh_token}`,
    `MCP_AUTH_TOKEN=${authToken}`,
    "",
  ].join("\n");

  writeFileSync(outPath, envContent, { mode: 0o600 });
  chmodSync(outPath, 0o600);
  console.log(`\nWrote ${outPath} (mode 0600) with a freshly generated MCP_AUTH_TOKEN.`);
  console.log("Next: start the server with `docker compose up -d` (or `npm run start:http`).");
  if (jsonPath) {
    console.log(`You can now delete ${jsonPath}.`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
