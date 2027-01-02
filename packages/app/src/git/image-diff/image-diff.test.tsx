import { describe, it, expect } from "vitest";
import { isImageFilePath } from "./file-type";
import {
  IMAGE_DIFF_MAX_BYTES,
  fetchImageDiffData,
  isImageDiffImmutable,
  type ImageDiffClient,
} from "./use-image-diff-query";

function createOkBlobResponse(path: string, ref: string) {
  return {
    status: "ok" as const,
    cwd: "/repo",
    ref,
    path,
    mimeType: "image/png",
    size: 4,
    base64Data: "AQIDBA==",
    requestId: "req-1",
  };
}

function createOkFileResponse(path = "logo.png") {
  return {
    bytes: new Uint8Array([1, 2, 3, 4]),
    mime: "image/png",
    size: 4,
    path,
    kind: "image" as const,
    modifiedAt: "2026-12-07T00:00:00Z",
  };
}

describe("isImageFilePath", () => {
  it("detects image file extensions correctly", () => {
    expect(isImageFilePath("test.png")).toBe(true);
    expect(isImageFilePath("assets/image.JPEG")).toBe(true);
    expect(isImageFilePath("icon.svg")).toBe(true);
    expect(isImageFilePath("photo.webp")).toBe(true);
    expect(isImageFilePath("fav.ico")).toBe(true);
    expect(isImageFilePath("graphic.bmp")).toBe(true);
    expect(isImageFilePath("picture.avif")).toBe(true);
    expect(isImageFilePath("animation.gif")).toBe(true);
  });

  it("rejects non-image extensions", () => {
    expect(isImageFilePath("document.txt")).toBe(false);
    expect(isImageFilePath("source.ts")).toBe(false);
    expect(isImageFilePath("data.json")).toBe(false);
    expect(isImageFilePath("README.md")).toBe(false);
    expect(isImageFilePath("archive.tar.gz")).toBe(false);
    expect(isImageFilePath("image_without_extension")).toBe(false);
  });
});

describe("fetchImageDiffData & isImageDiffImmutable", () => {
  it("marks partial failure retryable when before blob throws and after succeeds", async () => {
    const client: ImageDiffClient = {
      readGitBlob: async () => {
        throw new Error("Request timeout");
      },
      readFile: async () => createOkFileResponse(),
    };

    const result = await fetchImageDiffData({
      client,
      cwd: "/repo",
      baseRef: "HEAD",
      targetRef: undefined,
      path: "logo.png",
      oldPath: "",
      isNew: false,
      isDeleted: false,
    });

    expect(result.before).toBeNull();
    expect(result.beforeFailed).toBe(true);
    expect(result.after).not.toBeNull();
    expect(result.afterFailed).toBe(false);
    expect(isImageDiffImmutable(result, { isNew: false, isDeleted: false })).toBe(false);
  });

  it("marks partial failure retryable when after blob returns status error", async () => {
    const client: ImageDiffClient = {
      readGitBlob: async (_cwd, ref, path) => {
        if (ref === "origin/main") {
          return createOkBlobResponse(path, ref);
        }
        return {
          status: "error",
          cwd: "/repo",
          ref,
          path,
          error: "transient git error",
          requestId: "req-2",
        };
      },
      readFile: async () => {
        throw new Error("not used");
      },
    };

    const result = await fetchImageDiffData({
      client,
      cwd: "/repo",
      baseRef: "origin/main",
      targetRef: "HEAD",
      path: "logo.png",
      oldPath: "",
      isNew: false,
      isDeleted: false,
    });

    expect(result.before).not.toBeNull();
    expect(result.beforeFailed).toBe(false);
    expect(result.after).toBeNull();
    expect(result.afterFailed).toBe(true);
    expect(isImageDiffImmutable(result, { isNew: false, isDeleted: false })).toBe(false);
  });

  it("marks result immutable when both sides succeed or terminal missing/too_large accompanies loaded side", async () => {
    const okClient: ImageDiffClient = {
      readGitBlob: async (_cwd, ref, path) => createOkBlobResponse(path, ref),
      readFile: async () => createOkFileResponse(),
    };

    const bothLoaded = await fetchImageDiffData({
      client: okClient,
      cwd: "/repo",
      baseRef: "HEAD",
      targetRef: undefined,
      path: "logo.png",
      oldPath: "",
      isNew: false,
      isDeleted: false,
    });
    expect(bothLoaded.beforeFailed).toBe(false);
    expect(bothLoaded.afterFailed).toBe(false);
    expect(isImageDiffImmutable(bothLoaded, { isNew: false, isDeleted: false })).toBe(true);

    const tooLargeBeforeClient: ImageDiffClient = {
      readGitBlob: async (_cwd, ref, path) => ({
        status: "too_large",
        cwd: "/repo",
        ref,
        path,
        size: 10_000_000,
        requestId: "req-3",
      }),
      readFile: async () => createOkFileResponse(),
    };

    const terminalMissing = await fetchImageDiffData({
      client: tooLargeBeforeClient,
      cwd: "/repo",
      baseRef: "HEAD",
      targetRef: undefined,
      path: "logo.png",
      oldPath: "",
      isNew: false,
      isDeleted: false,
    });
    expect(terminalMissing.before).toBeNull();
    expect(terminalMissing.beforeFailed).toBe(false);
    expect(terminalMissing.after).not.toBeNull();
    expect(isImageDiffImmutable(terminalMissing, { isNew: false, isDeleted: false })).toBe(true);
  });

  it("keeps new or deleted image diffs retryable when the required side fails", async () => {
    const failingClient: ImageDiffClient = {
      readGitBlob: async () => {
        throw new Error("timeout");
      },
      readFile: async () => {
        throw new Error("timeout");
      },
    };

    const newFailed = await fetchImageDiffData({
      client: failingClient,
      cwd: "/repo",
      baseRef: "HEAD",
      targetRef: undefined,
      path: "added.png",
      oldPath: "",
      isNew: true,
      isDeleted: false,
    });
    expect(newFailed.afterFailed).toBe(true);
    expect(isImageDiffImmutable(newFailed, { isNew: true, isDeleted: false })).toBe(false);

    const deletedFailed = await fetchImageDiffData({
      client: failingClient,
      cwd: "/repo",
      baseRef: "HEAD",
      targetRef: undefined,
      path: "removed.png",
      oldPath: "",
      isNew: false,
      isDeleted: true,
    });
    expect(deletedFailed.beforeFailed).toBe(true);
    expect(isImageDiffImmutable(deletedFailed, { isNew: false, isDeleted: true })).toBe(false);
  });

  it("passes IMAGE_DIFF_MAX_BYTES to readFile and treats oversized working images as unavailable", async () => {
    let seenBlobMaxBytes: number | undefined;
    let seenFileMaxBytes: number | undefined;
    const client: ImageDiffClient = {
      readGitBlob: async (_cwd, ref, path, maxBytes) => {
        seenBlobMaxBytes = maxBytes;
        return createOkBlobResponse(path, ref);
      },
      readFile: async (_cwd, _path, _requestId, maxBytes) => {
        seenFileMaxBytes = maxBytes;
        throw new Error("File is too large to display");
      },
    };

    const result = await fetchImageDiffData({
      client,
      cwd: "/repo",
      baseRef: "HEAD",
      targetRef: undefined,
      path: "huge.png",
      oldPath: "",
      isNew: false,
      isDeleted: false,
    });

    expect(seenBlobMaxBytes).toBe(IMAGE_DIFF_MAX_BYTES);
    expect(seenFileMaxBytes).toBe(IMAGE_DIFF_MAX_BYTES);
    expect(result.before).not.toBeNull();
    expect(result.beforeFailed).toBe(false);
    expect(result.after).toBeNull();
    expect(result.afterFailed).toBe(false);
    expect(isImageDiffImmutable(result, { isNew: false, isDeleted: false })).toBe(true);
  });
});
