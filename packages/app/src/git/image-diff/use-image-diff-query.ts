import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useFetchQuery } from "@/data/query";
import { gitImageDiffQueryKey } from "@/git/query-keys";
import { measureImage } from "@/components/zoomable-viewport/image-size";

export interface ImageDetails {
  uri: string;
  width: number;
  height: number;
  size: number;
}

export interface ImageDiffData {
  before: ImageDetails | null;
  after: ImageDetails | null;
}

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

async function fetchBeforeImage(
  client: DaemonClient,
  cwd: string,
  baseRef: string,
  path: string,
): Promise<ImageDetails | null> {
  const blobRes = await client.readGitBlob(cwd, baseRef, path);
  if (blobRes.status !== "ok") return null;
  const uri = `data:${blobRes.mimeType};base64,${blobRes.base64Data}`;
  const dimensions = await resolveImageDimensions(uri);
  return { uri, width: dimensions.width, height: dimensions.height, size: blobRes.size };
}

async function fetchAfterImage(
  client: DaemonClient,
  cwd: string,
  path: string,
  targetRef: string | undefined,
): Promise<ImageDetails | null> {
  if (targetRef) {
    const blobRes = await client.readGitBlob(cwd, targetRef, path);
    if (blobRes.status !== "ok") return null;
    const uri = `data:${blobRes.mimeType};base64,${blobRes.base64Data}`;
    const dimensions = await resolveImageDimensions(uri);
    return { uri, width: dimensions.width, height: dimensions.height, size: blobRes.size };
  }

  const fileRes = await client.readFile(cwd, path);
  if (!fileRes?.bytes) return null;
  const base64 = uint8ArrayToBase64(fileRes.bytes);
  const uri = `data:${fileRes.mime};base64,${base64}`;
  const dimensions = await resolveImageDimensions(uri);
  return { uri, width: dimensions.width, height: dimensions.height, size: fileRes.size };
}

interface UseImageDiffQueryOptions {
  client: DaemonClient | null;
  serverId: string;
  cwd: string;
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
  baseRef,
  targetRef,
  refreshKey,
  path,
  oldPath,
  isNew,
  isDeleted,
}: UseImageDiffQueryOptions) {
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
    ),
    queryFn: async () => {
      if (!client) throw new Error("Daemon client unavailable");

      let before: ImageDetails | null = null;
      let after: ImageDetails | null = null;

      if (!isNew) {
        try {
          before = await fetchBeforeImage(client, cwd, baseRef, oldPath || path);
        } catch (e) {
          console.warn("Failed to load before git blob:", e);
        }
      }

      if (!isDeleted) {
        try {
          after = await fetchAfterImage(client, cwd, path, targetRef);
        } catch (e) {
          console.warn("Failed to load after image:", e);
        }
      }

      return { before, after };
    },
    enabled: Boolean(client) && Boolean(cwd),
    // Only results with at least one loaded image are immutable; all-null
    // results stay retryable on the next mount.
    immutableWhen: (data) => data.before !== null || data.after !== null,
    dataShape: "value" as const,
  });
}
