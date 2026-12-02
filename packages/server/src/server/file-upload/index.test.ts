import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  decodeFileTransferFrame,
  encodeFileTransferFrame,
  FileTransferOpcode,
  type FileTransferFrame,
} from "@getpaseo/protocol/binary-frames/index";
import { FileUploadStore } from "./index.js";
import { UploadBudget } from "./upload-budget.js";

const tempDirs: string[] = [];

describe("file uploads", () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stores chunked upload bytes and returns an uploaded-file attachment", async () => {
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome });

    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-upload",
    });
    await expect(uploads.receiveFrame(uploadBegins("req-upload"))).resolves.toBeNull();
    await expect(uploads.receiveFrame(uploadChunk("req-upload", "hello"))).resolves.toBeNull();
    await expect(uploads.receiveFrame(uploadChunk("req-upload", " world"))).resolves.toBeNull();

    const path = uploadedPath(paseoHome, "notes.txt");
    await expect(uploads.receiveFrame(uploadEnds("req-upload"))).resolves.toEqual({
      type: "file.upload.response",
      payload: {
        requestId: "req-upload",
        file: {
          type: "uploaded_file",
          id: expect.any(String),
          fileName: "notes.txt",
          mimeType: "text/plain",
          size: 11,
          path,
        },
        error: null,
      },
    });
    expect(readFileSync(path, "utf8")).toBe("hello world");
  });

  it("limits open uploads and queued bytes across a session and principal", async () => {
    const paseoHome = makePaseoHome();
    const firstQueuedBytes = 2 * (64 + Buffer.byteLength("first")) + 4;
    const secondBeginBytes = 64 + Buffer.byteLength("second");
    const principalBudget = new UploadBudget({
      maxUploads: 2,
      maxBufferBytes: firstQueuedBytes + secondBeginBytes,
    });
    const limits = { maxUploads: 1, maxBufferBytes: firstQueuedBytes };
    const first = new FileUploadStore({ paseoHome, limits, principalBudget });
    const second = new FileUploadStore({ paseoHome, limits, principalBudget });
    const third = new FileUploadStore({ paseoHome, limits, principalBudget });
    const source = {};
    const begin = (store: FileUploadStore, requestId: string, finished = vi.fn()) =>
      store.beginUpload(
        {
          type: "file.upload.request",
          requestId,
          fileName: "notes.txt",
          mimeType: "text/plain",
          size: 11,
          modifiedAt: "2026-05-02T00:00:00.000Z",
        },
        source,
        finished,
      );

    const cancelFirst = begin(first, "first");
    const rejected = vi.fn();
    begin(first, "session-rejected", rejected);
    const cancelSecond = begin(second, "second");
    begin(third, "principal-rejected", rejected);
    for (const requestId of ["session-rejected", "principal-rejected"]) {
      expect(rejected).toHaveBeenCalledWith({
        type: "file.upload.response",
        payload: {
          requestId,
          file: null,
          error: "Too many concurrent uploads",
          code: "resource_limit",
        },
      });
    }
    await expect(
      third.receiveFrame(uploadBegins("principal-rejected"), source),
    ).resolves.toBeNull();
    expect(first.usage).toEqual({ openUploads: 1, bufferedBytes: 0 });
    expect(third.usage).toEqual({ openUploads: 0, bufferedBytes: 0 });

    const beginWrite = first.receiveFrame(uploadBegins("first"), source);
    const queuedWrite = first.receiveFrame(uploadChunk("first", "1234"), source);
    expect(first.usage).toEqual({ openUploads: 1, bufferedBytes: firstQueuedBytes });

    const secondBeginWrite = second.receiveFrame(uploadBegins("second"), source);
    const overBudget = second.receiveFrame(uploadChunk("second", "12"), source);
    expect(second.usage).toEqual({ openUploads: 0, bufferedBytes: secondBeginBytes });
    expect(principalBudget.buffer.bufferedBytes).toBe(firstQueuedBytes + secondBeginBytes);
    const overSessionBudget = first.receiveFrame(uploadChunk("first", "1"), source);
    expect(first.usage).toEqual({ openUploads: 0, bufferedBytes: firstQueuedBytes });
    const rejectedDuringCleanup = vi.fn();
    begin(first, "first", rejectedDuringCleanup);
    begin(third, "third", rejectedDuringCleanup);
    expect(rejectedDuringCleanup).toHaveBeenCalledTimes(2);
    await expect(overBudget).resolves.toMatchObject({
      type: "file.upload.response",
      payload: { requestId: "second", file: null, code: "resource_limit" },
    });

    await expect(overSessionBudget).resolves.toMatchObject({
      type: "file.upload.response",
      payload: { requestId: "first", file: null, code: "resource_limit" },
    });
    await Promise.all([beginWrite, queuedWrite, secondBeginWrite, cancelFirst(), cancelSecond()]);
    expect(first.usage).toEqual({ openUploads: 0, bufferedBytes: 0 });
    expect(principalBudget.idle).toBe(true);
    const acceptedAfterCleanup = vi.fn();
    const cancelReplacement = begin(first, "first", acceptedAfterCleanup);
    expect(acceptedAfterCleanup).not.toHaveBeenCalled();
    await cancelReplacement();
  });

  it("reserves principal upload capacity for local sessions when a host link is full", async () => {
    const paseoHome = makePaseoHome();
    const principalBudget = new UploadBudget({ maxUploads: 2, maxBufferBytes: 1024 });
    const hostLinkBudget = new UploadBudget({ maxUploads: 1, maxBufferBytes: 512 });
    const routed = new FileUploadStore({
      paseoHome,
      principalBudget,
      hostLinkBudget: (_source) => hostLinkBudget,
    });
    const local = new FileUploadStore({ paseoHome, principalBudget });
    const request = {
      type: "file.upload.request",
      requestId: "routed",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 0,
      modifiedAt: "2026-05-02T00:00:00.000Z",
    } as const;

    const cancelRouted = routed.beginUpload(request);
    const rejected = vi.fn();
    const cancelSecond = routed.beginUpload(
      { ...request, requestId: "second" },
      undefined,
      rejected,
    );
    const cancelLocal = local.beginUpload({ ...request, requestId: "local" });
    try {
      expect(rejected).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ requestId: "second", code: "resource_limit" }),
        }),
      );
      expect(local.usage.openUploads).toBe(1);
      expect(hostLinkBudget.idle).toBe(false);
    } finally {
      await Promise.all([cancelSecond(), cancelRouted(), cancelLocal()]);
    }
    expect(hostLinkBudget.idle).toBe(true);
    expect(principalBudget.idle).toBe(true);
  });

  it("keeps the original file name for non-ASCII and punctuated names", async () => {
    const uploads = new FileUploadStore({ paseoHome: makePaseoHome() });

    for (const fileName of [
      "2026年9月绩效计划表.xlsx",
      "테스트 파일 (1).xlsx",
      "résumé [final] & notes, v2.pdf",
      "cafe\u0301 हिंदी.txt",
    ]) {
      const file = await uploadNamed(uploads, fileName);
      expect(file?.fileName).toBe(fileName);
      expect(basename(file!.path)).toBe(fileName);
      expect(readFileSync(file!.path, "utf8")).toBe("hello world");
    }
  });

  it("replaces path separators, control characters, and characters Windows rejects", async () => {
    const uploads = new FileUploadStore({ paseoHome: makePaseoHome() });

    await expect(uploadNamed(uploads, "../../etc/passwd")).resolves.toMatchObject({
      fileName: "passwd",
    });
    const backslashed = await uploadNamed(uploads, "dir\\name.txt");
    expect(backslashed?.fileName).not.toContain("\\");
    expect(backslashed?.fileName).toMatch(/name\.txt$/);
    await expect(uploadNamed(uploads, 'a<b>:"c|?*.txt')).resolves.toMatchObject({
      fileName: "a_b___c___.txt",
    });
    await expect(uploadNamed(uploads, "line\nbreak.txt")).resolves.toMatchObject({
      fileName: "line_break.txt",
    });
  });

  it("shortens a long non-ASCII name to the file system limit and keeps its extension", async () => {
    const uploads = new FileUploadStore({ paseoHome: makePaseoHome() });

    const file = await uploadNamed(uploads, `${"绩".repeat(100)}.xlsx`);

    expect(file?.fileName).toBe(`${"绩".repeat(83)}.xlsx`);
    expect(Buffer.byteLength(file!.fileName)).toBeLessThanOrEqual(255);
    expect(readFileSync(file!.path, "utf8")).toBe("hello world");
  });

  it("rejects chunks beyond the declared size and removes the partial file", async () => {
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome });

    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 5,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-overflow",
    });
    await expect(uploads.receiveFrame(uploadBegins("req-overflow"))).resolves.toBeNull();

    const path = uploadedPath(paseoHome, "notes.txt");
    const uploadDir = dirname(path);
    await expect(uploads.receiveFrame(uploadChunk("req-overflow", "hello!"))).resolves.toEqual({
      type: "file.upload.response",
      payload: {
        requestId: "req-overflow",
        file: null,
        error: "Upload exceeded declared size: expected 5, received 6.",
      },
    });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(uploadDir)).toBe(false);
  });

  it("preserves chunk order when frames arrive before earlier disk writes finish", async () => {
    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome });

    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-queued",
    });

    const results = await Promise.all([
      uploads.receiveFrame(uploadBegins("req-queued")),
      uploads.receiveFrame(uploadChunk("req-queued", "hello")),
      uploads.receiveFrame(uploadChunk("req-queued", " world")),
      uploads.receiveFrame(uploadEnds("req-queued")),
    ]);

    expect(results.slice(0, 3)).toEqual([null, null, null]);
    expect(results[3]?.payload.error).toBeNull();
    expect(readFileSync(uploadedPath(paseoHome, "notes.txt"), "utf8")).toBe("hello world");
  });

  it("replaces duplicate upload starts without letting the old stale timeout evict the replacement", async () => {
    vi.useFakeTimers();

    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome, staleUploadTimeoutMs: 50 });

    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "old.txt",
      mimeType: "text/plain",
      size: 3,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-duplicate",
    });
    await expect(uploads.receiveFrame(uploadBegins("req-duplicate"))).resolves.toBeNull();
    await expect(uploads.receiveFrame(uploadChunk("req-duplicate", "old"))).resolves.toBeNull();

    await vi.advanceTimersByTimeAsync(25);
    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "new.txt",
      mimeType: "text/plain",
      size: 3,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-duplicate",
    });
    await vi.advanceTimersByTimeAsync(30);

    await expect(uploads.receiveFrame(uploadBegins("req-duplicate"))).resolves.toBeNull();
    await expect(uploads.receiveFrame(uploadChunk("req-duplicate", "new"))).resolves.toBeNull();
    const path = uploadedPath(paseoHome, "new.txt");
    await expect(uploads.receiveFrame(uploadEnds("req-duplicate"))).resolves.toEqual({
      type: "file.upload.response",
      payload: {
        requestId: "req-duplicate",
        file: {
          type: "uploaded_file",
          id: expect.any(String),
          fileName: "new.txt",
          mimeType: "text/plain",
          size: 3,
          path,
        },
        error: null,
      },
    });
    expect(readFileSync(path, "utf8")).toBe("new");
  });

  it("keeps an active upload alive beyond the initial stale timeout", async () => {
    vi.useFakeTimers();

    const paseoHome = makePaseoHome();
    const uploads = new FileUploadStore({ paseoHome, staleUploadTimeoutMs: 50 });

    uploads.beginUpload({
      type: "file.upload.request",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 11,
      modifiedAt: "2026-05-02T00:00:00.000Z",
      requestId: "req-slow-active",
    });

    await vi.advanceTimersByTimeAsync(25);
    await expect(uploads.receiveFrame(uploadBegins("req-slow-active"))).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(30);
    await expect(uploads.receiveFrame(uploadChunk("req-slow-active", "hello"))).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(30);
    await expect(
      uploads.receiveFrame(uploadChunk("req-slow-active", " world")),
    ).resolves.toBeNull();

    const path = uploadedPath(paseoHome, "notes.txt");
    await expect(uploads.receiveFrame(uploadEnds("req-slow-active"))).resolves.toEqual({
      type: "file.upload.response",
      payload: {
        requestId: "req-slow-active",
        file: {
          type: "uploaded_file",
          id: expect.any(String),
          fileName: "notes.txt",
          mimeType: "text/plain",
          size: 11,
          path,
        },
        error: null,
      },
    });
    expect(readFileSync(path, "utf8")).toBe("hello world");
  });
});

let uploadCount = 0;

async function uploadNamed(uploads: FileUploadStore, fileName: string) {
  const requestId = `req-named-${uploadCount++}`;
  uploads.beginUpload({
    type: "file.upload.request",
    fileName,
    mimeType: "text/plain",
    size: 11,
    modifiedAt: "2026-05-02T00:00:00.000Z",
    requestId,
  });
  await uploads.receiveFrame(uploadBegins(requestId));
  await uploads.receiveFrame(uploadChunk(requestId, "hello world"));
  const response = await uploads.receiveFrame(uploadEnds(requestId));
  expect(response?.payload.error).toBeNull();
  return response?.payload.file;
}

function makePaseoHome(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "file-upload-test-")));
  tempDirs.push(root);
  return root;
}

function uploadBegins(requestId: string): FileTransferFrame {
  return decodeUploadFrame(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileBegin,
      requestId,
      metadata: {
        mime: "text/plain",
        size: 11,
        encoding: "binary",
        modifiedAt: "2026-05-02T00:00:00.000Z",
        fileName: "notes.txt",
      },
    }),
  );
}

function uploadChunk(requestId: string, text: string): FileTransferFrame {
  return decodeUploadFrame(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileChunk,
      requestId,
      payload: new TextEncoder().encode(text),
    }),
  );
}

function uploadEnds(requestId: string): FileTransferFrame {
  return decodeUploadFrame(
    encodeFileTransferFrame({
      opcode: FileTransferOpcode.FileEnd,
      requestId,
    }),
  );
}

function decodeUploadFrame(bytes: Uint8Array): FileTransferFrame {
  const frame = decodeFileTransferFrame(bytes);
  if (!frame) {
    throw new Error("Expected file transfer frame");
  }
  return frame;
}

function uploadedPath(paseoHome: string, fileName: string): string {
  const root = join(paseoHome, "uploads");
  const file = readdirSync(root)
    .map((id) => join(root, id, fileName))
    .find((candidate) => existsSync(candidate));
  if (!file) throw new Error(`Upload file ${fileName} is missing`);
  return file;
}
