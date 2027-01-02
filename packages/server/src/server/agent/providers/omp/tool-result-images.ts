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
  materializeToolCallImages,
} from "../provider-image-output.js";
import { OmpImageContentSchema, type OmpImageContent } from "./rpc-types.js";
import type { OmpToolResult, OmpTrackedToolCall } from "./tool-call-detail.js";

export interface OmpToolResultImagesSplit {
  result: OmpToolResult;
  resultWithPlaceholders: OmpToolResult;
  images: OmpImageContent[];
}

function toNullableOmpToolResult(result: Exclude<OmpToolResult, string | null>): OmpToolResult {
  for (const value of Object.values(result)) {
    if (value !== undefined) {
      return result;
    }
  }
  return null;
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
  const images: OmpImageContent[] = [];
  if (
    !result ||
    typeof result === "string" ||
    !result.content?.some((block) => block.type === "image")
  ) {
    return { result, resultWithPlaceholders: result, images };
  }

  const contentWithoutImages: typeof result.content = [];
  const contentWithPlaceholders: typeof result.content = [];
  for (const block of result.content) {
    if (block.type !== "image") {
      contentWithoutImages.push(block);
      contentWithPlaceholders.push(block);
      continue;
    }
    const image = OmpImageContentSchema.safeParse(block);
    if (image.success) {
      images.push(image.data);
    }
    contentWithPlaceholders.push({ type: "text", text: "[image]" });
  }

  let resultWithoutImages: OmpToolResult;
  if (contentWithoutImages.length > 0) {
    resultWithoutImages = { ...result, content: contentWithoutImages };
  } else {
    const { content: _omittedContent, ...rest } = result;
    resultWithoutImages = toNullableOmpToolResult(rest);
  }
  return {
    result: resultWithoutImages,
    resultWithPlaceholders: { ...result, content: contentWithPlaceholders },
    images,
  };
}

export async function materializeOmpToolResultImages(options: {
  images: readonly OmpImageContent[];
  blobDirectory?: string;
  fallbackFilePath?: string | null;
  logger?: Pick<Logger, "warn">;
  callId?: string | null;
}): Promise<ToolCallImage[] | undefined> {
  const { images, blobDirectory, fallbackFilePath, logger, callId } = options;
  if (images.length === 0) {
    return undefined;
  }
  return materializeToolCallImages(images, {
    fallbackFilePath,
    logger,
    callId,
    materialize: async ({ data, mimeType }) => {
      if (data.startsWith("blob:")) {
        const bytes = await readOmpImageBlobBytes(data, blobDirectory);
        return materializeProviderImageBytes({
          bytes,
          mimeType: mimeType ?? "image/png",
        });
      }
      return materializeProviderImage({ data, mimeType });
    },
  });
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
