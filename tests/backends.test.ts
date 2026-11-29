import { describe, expect, test } from "vitest";
import { GoogleDriveBackend } from "../src/backends/gdrive.ts";
import { SharePointGraphBackend } from "../src/backends/graph.ts";
import { ConflictError } from "../src/types.ts";

describe("GoogleDriveBackend (mocked fetch)", () => {
  test("verifies headRevisionId:sha256 CAS and ignores metadata-only revision bumps", async () => {
    let remoteContent = "v1 body";
    let remoteRev = "rev-1";
    let patchCalls = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("oauth2.googleapis.com/token")) {
        return Response.json({ access_token: "tok-1", expires_in: 3600 });
      }
      if (url.includes("/drive/v3/files?") && (!init?.method || init.method === "GET")) {
        return Response.json({
          files: [
            {
              id: "file-1",
              name: "STATUS.md",
              mimeType: "text/markdown",
              size: String(remoteContent.length),
              modifiedTime: "2026-11-29T00:00:00Z",
              headRevisionId: remoteRev,
            },
          ],
        });
      }
      if (url.includes("/drive/v3/files/file-1?alt=media")) {
        return new Response(remoteContent, { status: 200 });
      }
      if (url.includes("/upload/drive/v3/files/file-1") && init?.method === "PATCH") {
        patchCalls += 1;
        remoteContent = String(init.body ?? "");
        remoteRev = `rev-${patchCalls + 1}`;
        return Response.json({
          id: "file-1",
          name: "STATUS.md",
          mimeType: "text/markdown",
          size: String(remoteContent.length),
          modifiedTime: "2026-11-29T00:01:00Z",
          headRevisionId: remoteRev,
        });
      }
      throw new Error(`Unexpected fetch: ${init?.method ?? "GET"} ${url}`);
    };

    const backend = new GoogleDriveBackend({
      rootFolderId: "root-folder-id",
      clientId: "cid",
      clientSecret: "csec", // pragma: allowlist secret
      refreshToken: "rtok",
      fetchFn: mockFetch,
    });

    const first = await backend.read("STATUS.md");
    expect(first.content).toBe("v1 body");

    // Simulate background Drive revision bump with identical bytes -> should still succeed
    remoteRev = "rev-1-metadata-bump";
    const updated = await backend.update("STATUS.md", "v2 body", first.meta.version);
    expect(patchCalls).toBe(1);
    expect(updated.version).not.toBe(first.meta.version);

    // Stale update using v1 token -> must fail with ConflictError without calling PATCH
    await expect(backend.update("STATUS.md", "v3 stale", first.meta.version)).rejects.toBeInstanceOf(ConflictError);
    expect(patchCalls).toBe(1);
  });
});

describe("SharePointGraphBackend (mocked fetch)", () => {
  test("sends If-Match header and maps HTTP 412 to ConflictError", async () => {
    const seenIfMatch: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("login.microsoftonline.com")) {
        return Response.json({ access_token: "graph-tok", expires_in: 3600 });
      }
      if (init?.method === "PUT" && url.includes("/content")) {
        const headers = new Headers(init.headers);
        const ifMatch = headers.get("If-Match") ?? "";
        seenIfMatch.push(ifMatch);
        if (ifMatch !== '"etag-current"') {
          return new Response("Precondition Failed", { status: 412 });
        }
        return Response.json({
          id: "item-1",
          name: "STATUS.md",
          size: 7,
          lastModifiedDateTime: "2026-11-29T00:02:00Z",
          eTag: '"etag-next"',
          file: { mimeType: "text/markdown" },
        });
      }
      if (url.endsWith("/content")) {
        return new Response("current remote body", { status: 200 });
      }
      return Response.json({
        id: "item-1",
        name: "STATUS.md",
        size: 19,
        lastModifiedDateTime: "2026-11-29T00:01:00Z",
        eTag: '"etag-current"',
        file: { mimeType: "text/markdown" },
      });
    };

    const backend = new SharePointGraphBackend({
      tenantId: "tenant-1",
      clientId: "cid",
      clientSecret: "csec", // pragma: allowlist secret
      driveId: "drive-1",
      rootPath: "Shared Documents/workspace",
      fetchFn: mockFetch,
    });

    const ok = await backend.update("STATUS.md", "updated", '"etag-current"');
    expect(ok.version).toBe('"etag-next"');

    await expect(backend.update("STATUS.md", "stale", '"etag-old"')).rejects.toBeInstanceOf(ConflictError);
    expect(seenIfMatch).toEqual(['"etag-current"', '"etag-old"']);
  });
});
