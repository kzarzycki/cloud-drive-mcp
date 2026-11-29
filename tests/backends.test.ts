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

  test("serializes concurrent folder creation, rejects duplicates/native/binary files, handles ':' in rev, coalesces token refresh", async () => {
    let tokenCalls = 0;
    let folderCreates = 0;
    const folders = new Map<string, string>();
    const createdFiles = new Map<string, { id: string; content: string }>();

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("oauth2.googleapis.com/token")) {
        tokenCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return Response.json({ access_token: "tok-shared", expires_in: 3600 });
      }
      if (url.includes("/drive/v3/files?") && (!init?.method || init.method === "GET")) {
        const q = new URL(url).searchParams.get("q") ?? "";
        if (q.includes("name = 'dup.txt'")) {
          return Response.json({
            files: [
              { id: "d1", name: "dup.txt", mimeType: "text/plain" },
              { id: "d2", name: "dup.txt", mimeType: "text/plain" },
            ],
          });
        }
        if (q.includes("name = 'gdoc'")) {
          return Response.json({
            files: [{ id: "g1", name: "gdoc", mimeType: "application/vnd.google-apps.document" }],
          });
        }
        if (q.includes("name = 'bin.dat'")) {
          return Response.json({
            files: [{ id: "b1", name: "bin.dat", mimeType: "application/octet-stream", size: "3" }],
          });
        }
        if (q.includes("name = 'colonrev.txt'")) {
          return Response.json({
            files: [
              {
                id: "c1",
                name: "colonrev.txt",
                mimeType: "text/plain",
                size: "2",
                headRevisionId: "rev:with:colons",
              },
            ],
          });
        }
        if (q.includes("name = 'newdir'")) {
          const id = folders.get("newdir");
          return Response.json({
            files: id ? [{ id, name: "newdir", mimeType: "application/vnd.google-apps.folder" }] : [],
          });
        }
        return Response.json({ files: [] });
      }
      if (url.includes("/upload/drive/v3/files?") && init?.method === "POST") {
        const id = `f-${createdFiles.size + 1}`;
        createdFiles.set(id, { id, content: String(init.body ?? "") });
        return Response.json({ id, name: id, mimeType: "text/plain", headRevisionId: "r1" });
      }
      if (url.includes("/drive/v3/files?") && init?.method === "POST") {
        folderCreates += 1;
        await new Promise((r) => setTimeout(r, 15));
        const body = JSON.parse(String(init.body)) as { name: string };
        const id = `folder-${folderCreates}`;
        folders.set(body.name, id);
        return Response.json({ id });
      }
      if (url.includes("/drive/v3/files/b1?alt=media")) {
        return new Response(new Uint8Array([0xff, 0xfe, 0x00]), { status: 200 });
      }
      if (url.includes("/drive/v3/files/c1?alt=media")) {
        return new Response("hi", { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${init?.method ?? "GET"} ${url}`);
    };

    const backend = new GoogleDriveBackend({
      rootFolderId: "root-id",
      clientId: "cid",
      clientSecret: "csec", // pragma: allowlist secret
      refreshToken: "rtok",
      fetchFn: mockFetch,
    });

    // Concurrent creates in a brand-new folder -> only 1 token refresh & 1 folder creation
    await Promise.all([backend.create("newdir/a.txt", "a"), backend.create("newdir/b.txt", "b")]);
    expect(tokenCalls).toBe(1);
    expect(folderCreates).toBe(1);

    // Duplicate name rejected explicitly
    await expect(backend.read("dup.txt")).rejects.toMatchObject({ code: "DUPLICATE_NAME" });

    // Google Workspace native file rejected
    await expect(backend.read("gdoc")).rejects.toMatchObject({ code: "UNSUPPORTED_FILE_TYPE" });

    // Non-UTF-8 binary file rejected cleanly
    await expect(backend.read("bin.dat")).rejects.toMatchObject({ code: "UNSUPPORTED_FILE_TYPE" });

    // headRevisionId containing ':' uses lastIndexOf(':') for CAS matching
    const readColon = await backend.read("colonrev.txt");
    expect(backend.versionMatches(readColon.meta.version, `other:rev:${readColon.meta.version.split(":").pop()}`)).toBe(
      true,
    );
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

  test("coalesces concurrent Graph OAuth token refreshes", async () => {
    let tokenCalls = 0;
    const backend = new SharePointGraphBackend({
      tenantId: "tenant-1",
      clientId: "cid",
      clientSecret: "csec", // pragma: allowlist secret
      driveId: "drive-1",
      rootPath: "workspace",
      fetchFn: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("login.microsoftonline.com")) {
          tokenCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return Response.json({ access_token: "graph-tok", expires_in: 3600 });
        }
        if (url.endsWith("/content")) {
          return new Response("hello", { status: 200 });
        }
        return Response.json({
          id: "i1",
          name: "a.md",
          size: 5,
          eTag: '"e1"',
          file: { mimeType: "text/markdown" },
        });
      },
    });

    await Promise.all([backend.read("a.md"), backend.read("b.md")]);
    expect(tokenCalls).toBe(1);
  });

  test("blocks If-Match '*' bypass, paginates list(), hardens create(), rejects >4 MiB, missing eTag, and read TOCTOU", async () => {
    let seenIfNoneMatch = "";
    let precheckStatus = 404;
    let putStatus = 201;
    let contentEtagHeader: string | null = '"etag-1"';
    let itemEtag: string | undefined = '"etag-1"';

    const backend = new SharePointGraphBackend({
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
        if (url.includes("/children?$top=200")) {
          return Response.json({
            value: [{ id: "1", name: "a.md", size: 1, lastModifiedDateTime: "2026-11-29T00:00:00Z" }],
            "@odata.nextLink": "https://graph.microsoft.com/v1.0/drives/drive-1/page2",
          });
        }
        if (url.endsWith("/page2")) {
          return Response.json({
            value: [{ id: "2", name: "b.md", size: 2, lastModifiedDateTime: "2026-11-29T00:00:00Z" }],
          });
        }
        if (init?.method === "PUT" && url.includes("conflictBehavior=fail")) {
          seenIfNoneMatch = new Headers(init.headers).get("If-None-Match") ?? "";
          if (putStatus === 412) return new Response("Precondition Failed", { status: 412 });
          return Response.json({
            id: "new-1",
            name: "new.md",
            size: 2,
            eTag: '"etag-created"',
            file: { mimeType: "text/markdown" },
          });
        }
        if (url.includes("new.md") && (!init?.method || init.method === "GET")) {
          return new Response("err", { status: precheckStatus });
        }
        if (url.endsWith("/content")) {
          return new Response("body", {
            status: 200,
            headers: contentEtagHeader ? { ETag: contentEtagHeader } : {},
          });
        }
        return Response.json({
          id: "i1",
          name: "doc.md",
          size: 4,
          ...(itemEtag ? { eTag: itemEtag } : {}),
          file: { mimeType: "text/markdown" },
        });
      },
    });

    // Case-insensitive lock key
    expect(backend.normalizeLockKey("Docs/README.md")).toBe("docs/readme.md");

    // Blocks If-Match '*' and CRLF in update() and trash()
    await expect(backend.update("doc.md", "hi", "*")).rejects.toMatchObject({ code: "INVALID_VERSION" });
    await expect(backend.trash("doc.md", "*")).rejects.toMatchObject({ code: "INVALID_VERSION" });
    await expect(backend.update("doc.md", "hi", "e\r\nX: 1")).rejects.toMatchObject({ code: "INVALID_VERSION" });

    // Rejects >4 MiB writes in create() and update()
    const oversized = "a".repeat(4 * 1024 * 1024 + 1);
    await expect(backend.create("big.txt", oversized)).rejects.toBeInstanceOf(OversizedFileError);
    await expect(backend.update("big.txt", oversized, '"etag-1"')).rejects.toBeInstanceOf(OversizedFileError);

    // Follows @odata.nextLink in list()
    const entries = await backend.list("", 1);
    expect(entries.map((e) => e.path)).toEqual(["a.md", "b.md"]);

    // Fails on non-404 pre-check GET in create()
    precheckStatus = 500;
    await expect(backend.create("new.md", "hi")).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });

    // Sends If-None-Match: * on create() and maps 412 to ALREADY_EXISTS
    precheckStatus = 404;
    putStatus = 412;
    await expect(backend.create("new.md", "hi")).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    expect(seenIfNoneMatch).toBe("*");

    // Detects metadata/content ETag mismatch (TOCTOU) in read()
    contentEtagHeader = '"etag-changed"';
    await expect(backend.read("doc.md")).rejects.toBeInstanceOf(ConflictError);

    // Fails explicitly when item.eTag is missing
    itemEtag = undefined;
    contentEtagHeader = null;
    await expect(backend.read("doc.md")).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
  });
});
