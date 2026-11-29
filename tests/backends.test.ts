import { afterEach, describe, expect, test, vi } from "vitest";
import { GoogleDriveBackend } from "../src/backends/gdrive.ts";
import { SharePointGraphBackend } from "../src/backends/graph.ts";
import { CloudDriveError, ConflictError, OversizedFileError, PathValidationError } from "../src/types.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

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

  test("rejects invalid mimeType, enforces downloadContent size caps, and sanitizes upstream errors", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let fileSizeHeader: string | undefined = "5000";
    let bodyText = "x".repeat(5000);
    let returnUpstreamError = false;

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("oauth2.googleapis.com/token")) {
        return Response.json({ access_token: "tok-1", expires_in: 3600 });
      }
      if (returnUpstreamError) {
        return new Response("SECRET_INTERNAL_STACK_TRACE", { status: 502 });
      }
      if (url.includes("/drive/v3/files?")) {
        return Response.json({
          files: [
            {
              id: "file-big",
              name: "big.txt",
              mimeType: "text/plain",
              ...(fileSizeHeader ? { size: fileSizeHeader } : {}),
              headRevisionId: "rev-1",
            },
          ],
        });
      }
      if (url.includes("/drive/v3/files/file-big?alt=media")) {
        return new Response(bodyText, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const backend = new GoogleDriveBackend({
      rootFolderId: "root-folder-id",
      clientId: "cid",
      clientSecret: "csec", // pragma: allowlist secret
      refreshToken: "rtok",
      fetchFn: mockFetch,
    });

    // Rejects CRLF MIME injection
    await expect(backend.create("a.txt", "hello", "text/plain\r\nX-Evil: 1")).rejects.toThrow(CloudDriveError);

    // Rejects declared oversized file on read
    await expect(backend.read("big.txt", 100)).rejects.toBeInstanceOf(OversizedFileError);

    // Rejects streamed oversized file when item.size is absent
    fileSizeHeader = undefined;
    bodyText = "y".repeat(200);
    await expect(backend.read("big.txt", 100)).rejects.toBeInstanceOf(OversizedFileError);

    // Exercises downloadContent in duplicate create() and trash()
    bodyText = "small";
    await expect(backend.create("big.txt", "dup")).rejects.toThrow(CloudDriveError);
    await expect(backend.trash("big.txt", "wrong-ver")).rejects.toBeInstanceOf(ConflictError);

    // Sanitizes upstream error body
    returnUpstreamError = true;
    await expect(backend.read("big.txt")).rejects.toThrow("Google Drive API request failed (502)");
    expect(errSpy).toHaveBeenCalled();
    try {
      await backend.read("big.txt");
    } catch (e) {
      expect((e as Error).message).not.toContain("SECRET_INTERNAL_STACK_TRACE");
    }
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

  test("rejects ':' in Graph paths and invalid mimeType on create", async () => {
    const mockFetch: typeof fetch = async () => {
      throw new Error("should not fetch");
    };
    expect(
      () =>
        new SharePointGraphBackend({
          tenantId: "tenant-1",
          clientId: "cid",
          clientSecret: "csec", // pragma: allowlist secret
          driveId: "drive-1",
          rootPath: "bad:root",
          fetchFn: mockFetch,
        }),
    ).toThrow(PathValidationError);

    const backend = new SharePointGraphBackend({
      tenantId: "tenant-1",
      clientId: "cid",
      clientSecret: "csec", // pragma: allowlist secret
      driveId: "drive-1",
      rootPath: "workspace",
      fetchFn: mockFetch,
    });

    await expect(backend.read("bad:file.md")).rejects.toThrow(PathValidationError);
    await expect(backend.list("bad:dir", 1)).rejects.toThrow(PathValidationError);
    await expect(backend.search("q", "bad:dir")).rejects.toThrow(PathValidationError);
    await expect(backend.create("bad:file.md", "hi")).rejects.toThrow(PathValidationError);
    await expect(backend.update("bad:file.md", "hi", '"etag"')).rejects.toThrow(PathValidationError);
    await expect(backend.trash("bad:file.md", '"etag"')).rejects.toThrow(PathValidationError);
    await expect(backend.create("ok.md", "hi", "text/plain\r\nBad: 1")).rejects.toThrow(CloudDriveError);

    // Valid create sends validated Content-Type
    let seenContentType = "";
    const createBackend = new SharePointGraphBackend({
      tenantId: "tenant-1",
      clientId: "cid",
      clientSecret: "csec", // pragma: allowlist secret
      driveId: "drive-1",
      rootPath: "workspace",
      fetchFn: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("login.microsoftonline.com")) {
          return Response.json({ access_token: "graph-tok", expires_in: 3600 });
        }
        if (init?.method === "PUT") {
          seenContentType = new Headers(init.headers).get("Content-Type") ?? "";
          return Response.json({
            id: "item-new",
            name: "ok.md",
            size: 2,
            lastModifiedDateTime: "2026-11-29T00:00:00Z",
            eTag: '"etag-1"',
            file: { mimeType: "text/markdown" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    const created = await createBackend.create("ok.md", "hi", "text/markdown");
    expect(created.version).toBe('"etag-1"');
    expect(seenContentType).toBe("text/markdown; charset=UTF-8");
  });
});
