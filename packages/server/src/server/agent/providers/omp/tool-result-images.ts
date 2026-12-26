import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import {
  MAX_PROVIDER_IMAGE_BYTES,
  materializeProviderImage,
  renderProviderImageOutputAsAssistantMarkdown,
} from "../provider-image-output.js";
import type { OmpImageContent } from "./rpc-types.js";
import type { OmpToolResult } from "./tool-call-detail.js";

function isOmpImageContent(value: unknown): value is OmpImageContent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.type === "image" &&
    typeof record.data === "string" &&
    typeof record.mimeType === "string"
  );
}

export function splitOmpToolResultImages(result: OmpToolResult): {
  result: OmpToolResult;
  images: OmpImageContent[];
} {
  const images: OmpImageContent[] = [];
  if (!result || typeof result === "string" || !result.content) {
    return { result, images };
  }

  const rawContent = result.content;
  let firstImageIndex = -1;
  for (let i = 0; i < rawContent.length; i++) {
    if (rawContent[i]?.type === "image") {
      firstImageIndex = i;
      break;
    }
  }
  if (firstImageIndex === -1) {
    return { result, images };
  }

  const content = rawContent.slice();
  for (let i = firstImageIndex; i < rawContent.length; i++) {
    const block = rawContent[i];
    if (block?.type !== "image") continue;
    if (isOmpImageContent(block)) {
      images.push(block);
    }
    content[i] = { type: "text", text: "[image]" };
  }
  return { result: { ...result, content }, images };
}

export async function renderOmpToolResultImages(options: {
  images: OmpImageContent[];
  provider: string;
  turnId?: string;
  blobDirectory?: string;
  toolCallId?: string;
}): Promise<AgentStreamEvent[]> {
  const { images, provider, turnId, blobDirectory, toolCallId } = options;
  const events: AgentStreamEvent[] = [];
  for (const [imageIndex, image] of images.entries()) {
    const item = await renderProviderImageOutputAsAssistantMarkdown(image, {
      materialize: async ({ data, mimeType }) =>
        materializeProviderImage({
          data: data.startsWith("blob:") ? await readOmpImageBlob(data, blobDirectory) : data,
          mimeType,
        }),
      toolCallId,
      imageIndex,
    });
    if (item) events.push({ type: "timeline", provider, turnId, item });
  }
  return events;
}

// OMP 18 replaces inline image bytes in the transcript with a content hash.
async function readOmpImageBlob(reference: string, directory?: string): Promise<string> {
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
    return buffer.toString("base64");
  } finally {
    await file.close();
  }
}
