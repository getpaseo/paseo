import { describe, expect, test } from "vitest";

import { OmpImageContentSchema } from "./rpc-types.js";
import type { OmpToolResult } from "./tool-call-detail.js";
import { splitOmpToolResultImages } from "./tool-result-images.js";

describe("splitOmpToolResultImages", () => {
  test("returns original result unchanged when no image blocks exist", () => {
    const textResult: OmpToolResult = { content: [{ type: "text", text: "hello" }] };
    const split = splitOmpToolResultImages(textResult);
    expect(split.result).toBe(textResult);
    expect(split.images).toEqual([]);

    expect(splitOmpToolResultImages("plain string")).toEqual({
      result: "plain string",
      images: [],
    });
    expect(splitOmpToolResultImages(null)).toEqual({
      result: null,
      images: [],
    });
  });

  test("extracts valid images with unknown keys and replaces all image blocks with placeholders", () => {
    const validImage = {
      type: "image" as const,
      data: "aGVsbG8=",
      mimeType: "image/png",
      extraMeta: "preserved",
    };
    const malformedImageMissingMime = {
      type: "image" as const,
      data: "aGVsbG8=",
    };
    const malformedImageBadData = {
      type: "image" as const,
      data: 123,
      mimeType: "image/png",
    };

    const input = {
      content: [
        { type: "text", text: "before" },
        validImage,
        malformedImageMissingMime,
        malformedImageBadData,
        { type: "text", text: "after" },
      ],
      details: { ok: true },
    } as unknown as OmpToolResult;

    const split = splitOmpToolResultImages(input);
    expect(split.images).toEqual([validImage]);
    expect(split.result).toEqual({
      content: [
        { type: "text", text: "before" },
        { type: "text", text: "[image]" },
        { type: "text", text: "[image]" },
        { type: "text", text: "[image]" },
        { type: "text", text: "after" },
      ],
      details: { ok: true },
    });

    // Parity with OmpImageContentSchema.safeParse
    for (const block of [validImage, malformedImageMissingMime, malformedImageBadData]) {
      const zodRes = OmpImageContentSchema.safeParse(block);
      const singleSplit = splitOmpToolResultImages({
        content: [block],
      } as unknown as OmpToolResult);
      expect(singleSplit.images).toEqual(zodRes.success ? [zodRes.data] : []);
    }
  });
});
