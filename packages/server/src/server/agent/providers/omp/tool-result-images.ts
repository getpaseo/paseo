import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { ToolCallImage } from "@getpaseo/protocol/agent-types";
import type { Logger } from "pino";
import {
  MAX_PROVIDER_IMAGE_BYTES,
  materializeProviderImage,
  materializeProviderImageBytes,
  resolveToolResultImages,
  splitToolResultContentImages,
} from "../provider-image-output.js";
import { OmpImageContentSchema, type OmpImageContent } from "./rpc-types.js";
import type { OmpToolResult, OmpTrackedToolCall } from "./tool-call-detail.js";

export interface OmpToolResultImagesSplit {
  result: OmpToolResult;
  resultWithPlaceholders: OmpToolResult;
  images: OmpImageContent[];
}

export function readOmpToolFallbackFilePath(toolCall: OmpTrackedToolCall): string | null {
  if (toolCall.kind !== "read") {
    return null;
  }
  if (toolCall.args.path.startsWith("xd://") || /^https?:\/\//.test(toolCall.args.path)) {
    return null;
  }
  return toolCall.args.path;
}

export function splitOmpToolResultImages(result: OmpToolResult): OmpToolResultImagesSplit {
  return splitToolResultContentImages({
    result,
    isImageBlock: (block) => block.type === "image",
    extractImage: (block) => {
      if (block.type !== "image") {
        return null;
      }
      const parsed = OmpImageContentSchema.safeParse(block);
      return parsed.success ? parsed.data : null;
    },
    placeholderBlock: { type: "text", text: "[image]" },
  });
}

export async function resolveOmpToolResultImages(options: {
  split: OmpToolResultImagesSplit;
  blobDirectory?: string | (() => Promise<string | undefined>);
  fallbackFilePath?: string | null;
  logger?: Pick<Logger, "warn">;
  callId?: string | null;
}): Promise<{ images: ToolCallImage[] | undefined; result: OmpToolResult }> {
  const { split, blobDirectory, fallbackFilePath, logger, callId } = options;
  let resolvedBlobDirectoryPromise: Promise<string | undefined> | undefined;
  const getBlobDirectory = (): Promise<string | undefined> => {
    if (typeof blobDirectory === "function") {
      resolvedBlobDirectoryPromise ??= blobDirectory();
      return resolvedBlobDirectoryPromise;
    }
    return Promise.resolve(blobDirectory);
  };
  const resolved = await resolveToolResultImages({
    rawImages: split.images,
    outputWithoutImages: split.result,
    outputWithPlaceholders: split.resultWithPlaceholders,
    options: {
      fallbackFilePath,
      logger,
      callId,
      materialize: async ({ data, mimeType }) => {
        if (data.startsWith("blob:")) {
          const bytes = await readOmpImageBlobBytes(data, await getBlobDirectory());
          return materializeProviderImageBytes({
            bytes,
            mimeType: mimeType ?? "image/png",
          });
        }
        return materializeProviderImage({ data, mimeType });
      },
    },
  });
  return { images: resolved.images, result: resolved.output };
}

// OMP 18 replaces inline image bytes in the transcript with a content hash.
async function readOmpImageBlobBytes(reference: string, directory?: string): Promise<Uint8Array> {
  const hash = /^blob:sha256:([a-f0-9]{64})$/.exec(reference)?.[1];
  if (!hash || !directory) throw new Error("Unresolved OMP image reference");
  const file = await open(
    join(directory, hash),
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PROVIDER_IMAGE_BYTES) {
      throw new Error("Invalid OMP image blob");
    }
    const buffer = Buffer.allocUnsafe(stat.size);
    const { bytesRead } = await file.read({ buffer, position: 0 });
    if (bytesRead !== buffer.length || createHash("sha256").update(buffer).digest("hex") !== hash) {
      throw new Error("Invalid OMP image blob");
    }
    return buffer;
  } finally {
    await file.close();
  }
}
