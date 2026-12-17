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
import { OmpImageContentSchema, type OmpImageContent } from "./rpc-types.js";
import type { OmpToolResult } from "./tool-call-detail.js";

export function splitOmpToolResultImages(result: OmpToolResult): {
  result: OmpToolResult;
  images: OmpImageContent[];
} {
  const images: OmpImageContent[] = [];
  if (
    !result ||
    typeof result === "string" ||
    !result.content?.some((block) => block.type === "image")
  ) {
    return { result, images };
  }

  const content = result.content.map((block) => {
    if (block.type !== "image") return block;
    const image = OmpImageContentSchema.safeParse(block);
    if (image.success) images.push(image.data);
    return { type: "text", text: "[image]" };
  });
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
export async function readOmpImageBlob(reference: string, directory?: string): Promise<string> {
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
