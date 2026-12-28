import { describe, expect, it } from "vitest";
import {
  buildPreviewOverflowCacheKey,
  estimateUserMessageOverflow,
  rememberMessagePreviewOverflow,
  resolveInitialMessagePreviewOverflow,
  resolveUserMessageTextWidth,
} from "./preview-height";

describe("estimateUserMessageOverflow", () => {
  const phoneTextWidth = resolveUserMessageTextWidth(412);

  it("returns false for short prompts and attachment-only prompts", () => {
    expect(
      estimateUserMessageOverflow({
        text: "Fix the scrim flash",
        hasAttachments: false,
        textWidth: phoneTextWidth,
      }),
    ).toBe(false);
    expect(
      estimateUserMessageOverflow({
        text: "",
        hasAttachments: true,
        textWidth: phoneTextWidth,
      }),
    ).toBe(false);
  });

  it("returns true for multi-line prompts taller than the 240dp preview height", () => {
    const twelveLines = Array.from({ length: 12 }, (_, idx) => `Line ${idx + 1}`).join("\n");
    const elevenLines = Array.from({ length: 11 }, (_, idx) => `Line ${idx + 1}`).join("\n");

    expect(
      estimateUserMessageOverflow({
        text: elevenLines,
        hasAttachments: false,
        textWidth: phoneTextWidth,
      }),
    ).toBe(false);
    expect(
      estimateUserMessageOverflow({
        text: twelveLines,
        hasAttachments: false,
        textWidth: phoneTextWidth,
      }),
    ).toBe(true);
  });

  it("accounts for wrapping width, attachment row height, and font scale", () => {
    const tenLines = Array.from({ length: 10 }, (_, idx) => `Line ${idx + 1}`).join("\n");

    expect(
      estimateUserMessageOverflow({
        text: tenLines,
        hasAttachments: false,
        textWidth: phoneTextWidth,
      }),
    ).toBe(false);
    expect(
      estimateUserMessageOverflow({
        text: tenLines,
        hasAttachments: true,
        textWidth: phoneTextWidth,
      }),
    ).toBe(true);
    expect(
      estimateUserMessageOverflow({
        text: tenLines,
        hasAttachments: false,
        textWidth: phoneTextWidth,
        fontScale: 1.3,
      }),
    ).toBe(true);
  });

  it("remembers exact measured overflow per item, content length, and width bucket", () => {
    const keyNarrow = buildPreviewOverflowCacheKey({
      itemId: "borderline-msg",
      textLength: 20,
      hasAttachments: false,
      textWidth: 320,
      fontScale: 1,
    });
    const keyWide = buildPreviewOverflowCacheKey({
      itemId: "borderline-msg",
      textLength: 20,
      hasAttachments: false,
      textWidth: 700,
      fontScale: 1,
    });

    rememberMessagePreviewOverflow(keyNarrow, true);
    expect(
      resolveInitialMessagePreviewOverflow({
        cacheKey: keyNarrow,
        text: "short",
        hasAttachments: false,
        textWidth: 320,
        fontScale: 1,
      }),
    ).toBe(true);
    expect(
      resolveInitialMessagePreviewOverflow({
        cacheKey: keyWide,
        text: "short",
        hasAttachments: false,
        textWidth: 700,
        fontScale: 1,
      }),
    ).toBe(false);
  });
});
