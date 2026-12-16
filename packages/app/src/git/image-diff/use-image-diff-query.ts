import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useFetchQuery } from "@/data/query";
import { gitImageDiffQueryKey } from "@/git/query-keys";
import { measureImage } from "@/components/zoomable-viewport/image-size";

export const IMAGE_DIFF_MAX_BYTES = 5 * 1024 * 1024;
const WORKING_FILE_TOO_LARGE_ERROR = "File is too large to display";

export type ImageDiffClient = Pick<DaemonClient, "readGitBlob" | "readFile">;

export interface ImageDetails {
  uri: string;
  width: number;
  height: number;
  size: number;
}

export interface ImageDiffData {
  before: ImageDetails | null;
  after: ImageDetails | null;
  beforeFailed: boolean;
  afterFailed: boolean;
}

type SideFetchResult =
  | { status: "ok"; image: ImageDetails }
  | { status: "unavailable" }
  | { status: "failed" };

function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const len = bytes.byteLength;
  const chunkSize = 8192;
  for (let i = 0; i < len; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
}

async function resolveImageDimensions(uri: string): Promise<{ width: number; height: number }> {
  try {
    return await measureImage(uri);
  } catch {
    return { width: 0, height: 0 };
  }
}

async function fetchGitBlobImage(
  client: ImageDiffClient,
  cwd: string,
  ref: string,
  path: string,
): Promise<SideFetchResult> {
  try {
    const blobRes = await client.readGitBlob(cwd, ref, path, IMAGE_DIFF_MAX_BYTES);
    if (blobRes.status === "missing" || blobRes.status === "too_large") {
      return { status: "unavailable" };
    }
    if (blobRes.status !== "ok") {
      return { status: "failed" };
    }
    const uri = `data:${blobRes.mimeType};base64,${blobRes.base64Data}`;
    const dimensions = await resolveImageDimensions(uri);
    return {
      status: "ok",
      image: { uri, width: dimensions.width, height: dimensions.height, size: blobRes.size },
    };
  } catch (e) {
    console.warn(`Failed to load git blob (${ref}:${path}):`, e);
    return { status: "failed" };
  }
}

async function fetchWorkingImage(
  client: ImageDiffClient,
  cwd: string,
  path: string,
): Promise<SideFetchResult> {
  try {
    const fileRes = await client.readFile(cwd, path, undefined, IMAGE_DIFF_MAX_BYTES);
    if (!fileRes?.bytes) {
      return { status: "failed" };
    }
    if (fileRes.size > IMAGE_DIFF_MAX_BYTES || fileRes.bytes.byteLength > IMAGE_DIFF_MAX_BYTES) {
      return { status: "unavailable" };
    }
    const base64 = uint8ArrayToBase64(fileRes.bytes);
    const uri = `data:${fileRes.mime};base64,${base64}`;
    const dimensions = await resolveImageDimensions(uri);
    return {
      status: "ok",
      image: { uri, width: dimensions.width, height: dimensions.height, size: fileRes.size },
    };
  } catch (e) {
    if (e instanceof Error && e.message === WORKING_FILE_TOO_LARGE_ERROR) {
      return { status: "unavailable" };
    }
    console.warn(`Failed to load working image (${path}):`, e);
    return { status: "failed" };
  }
}

export interface FetchImageDiffOptions {
  client: ImageDiffClient;
  cwd: string;
  baseRef: string;
  targetRef: string | undefined;
  path: string;
  oldPath: string;
  isNew: boolean;
  isDeleted: boolean;
}

export async function fetchImageDiffData({
  client,
  cwd,
  baseRef,
  targetRef,
  path,
  oldPath,
  isNew,
  isDeleted,
}: FetchImageDiffOptions): Promise<ImageDiffData> {
  let before: ImageDetails | null = null;
  let after: ImageDetails | null = null;
  let beforeFailed = false;
  let afterFailed = false;

  if (!isNew) {
    const beforeResult = await fetchGitBlobImage(client, cwd, baseRef, oldPath || path);
    if (beforeResult.status === "ok") {
      before = beforeResult.image;
    } else if (beforeResult.status === "failed") {
      beforeFailed = true;
    }
  }

  if (!isDeleted) {
    const afterResult = targetRef
      ? await fetchGitBlobImage(client, cwd, targetRef, path)
      : await fetchWorkingImage(client, cwd, path);
    if (afterResult.status === "ok") {
      after = afterResult.image;
    } else if (afterResult.status === "failed") {
      afterFailed = true;
    }
  }

  return { before, after, beforeFailed, afterFailed };
}

export function isImageDiffImmutable(
  data: ImageDiffData,
  options: { isNew: boolean; isDeleted: boolean },
): boolean {
  if (data.beforeFailed || data.afterFailed) return false;
  if (options.isNew) return data.after !== null;
  if (options.isDeleted) return data.before !== null;
  return data.before !== null || data.after !== null;
}

interface UseImageDiffQueryOptions {
  client: ImageDiffClient | null;
  serverId: string;
  cwd: string;
  fileRoot?: string;
  baseRef: string;
  targetRef: string | undefined;
  refreshKey: string | number | undefined;
  path: string;
  oldPath: string;
  isNew: boolean;
  isDeleted: boolean;
}

export function useImageDiffQuery({
  client,
  serverId,
  cwd,
  fileRoot,
  baseRef,
  targetRef,
  refreshKey,
  path,
  oldPath,
  isNew,
  isDeleted,
}: UseImageDiffQueryOptions) {
  const readRoot = fileRoot ?? cwd;
  return useFetchQuery<ImageDiffData>({
    queryKey: gitImageDiffQueryKey(
      serverId,
      cwd,
      baseRef,
      targetRef,
      refreshKey,
      path,
      oldPath || path,
      isNew,
      isDeleted,
      readRoot,
    ),
    queryFn: async () => {
      if (!client) throw new Error("Daemon client unavailable");
      return fetchImageDiffData({
        client,
        cwd: readRoot,
        baseRef,
        targetRef,
        path,
        oldPath,
        isNew,
        isDeleted,
      });
    },
    enabled: Boolean(client) && Boolean(cwd) && Boolean(readRoot),
    // Keep partial or total read failures retryable on the next mount so a
    // transient timeout on one side does not freeze "Unavailable" in cache.
    immutableWhen: (data) => isImageDiffImmutable(data, { isNew, isDeleted }),
    dataShape: "value" as const,
  });
}
