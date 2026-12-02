import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  onUtf8Text,
  utf8SafePrefix,
  utf8SafeSuffix,
  sliceUtf8Prefix,
  sliceUtf8Suffix,
} from "./utf8.js";

const JAPANESE = "日本語テスト";
const EMOJI_TEXT = "a😀b";

function textOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("utf8");
}

describe("utf8SafePrefix", () => {
  it.each([1, 2, 4, 5, 7, 8])("never cuts a character in half at %i bytes", (maxBytes) => {
    const prefix = utf8SafePrefix({ bytes: Buffer.from(JAPANESE), maxBytes });
    expect(textOf(prefix)).not.toContain("�");
    expect(prefix.length).toBeLessThanOrEqual(maxBytes);
    expect(JAPANESE.startsWith(textOf(prefix))).toBe(true);
  });

  it("keeps every whole character that fits", () => {
    expect(textOf(utf8SafePrefix({ bytes: Buffer.from(JAPANESE), maxBytes: 7 }))).toBe("日本");
    expect(textOf(utf8SafePrefix({ bytes: Buffer.from(EMOJI_TEXT), maxBytes: 4 }))).toBe("a");
    expect(textOf(utf8SafePrefix({ bytes: Buffer.from(EMOJI_TEXT), maxBytes: 5 }))).toBe("a😀");
  });

  it("returns the input when it already fits", () => {
    expect(textOf(utf8SafePrefix({ bytes: Buffer.from(JAPANESE), maxBytes: 100 }))).toBe(JAPANESE);
  });
});

describe("utf8SafeSuffix", () => {
  it.each([1, 2, 4, 5, 7, 8])("never starts inside a character at %i bytes", (maxBytes) => {
    const suffix = utf8SafeSuffix({ bytes: Buffer.from(JAPANESE), maxBytes });
    expect(textOf(suffix)).not.toContain("�");
    expect(suffix.length).toBeLessThanOrEqual(maxBytes);
    expect(JAPANESE.endsWith(textOf(suffix))).toBe(true);
  });

  it("keeps every whole character that fits", () => {
    expect(textOf(utf8SafeSuffix({ bytes: Buffer.from(JAPANESE), maxBytes: 7 }))).toBe(
      "テスト".slice(1),
    );
  });
});

describe("string slicing by bytes", () => {
  it("slices the start and the end of a string without replacement characters", () => {
    expect(sliceUtf8Prefix({ text: JAPANESE, maxBytes: 10 })).toBe("日本語");
    expect(sliceUtf8Suffix({ text: JAPANESE, maxBytes: 10 })).toBe("テスト");
    expect(sliceUtf8Prefix({ text: "short", maxBytes: 100 })).toBe("short");
    expect(sliceUtf8Suffix({ text: "short", maxBytes: 100 })).toBe("short");
  });
});

describe("onUtf8Text", () => {
  it.each([1, 2, 4, 5])(
    "decodes a stream split at byte %i without replacement characters",
    async (at) => {
      const stream = new PassThrough();
      const received: string[] = [];
      onUtf8Text({ stream, onText: (text) => received.push(text) });
      const bytes = Buffer.from(JAPANESE);
      stream.write(bytes.subarray(0, at));
      stream.write(bytes.subarray(at));
      stream.end();
      await new Promise((resolve) => stream.once("close", resolve));
      expect(received.join("")).toBe(JAPANESE);
    },
  );

  it("flushes a character the stream ended inside", async () => {
    const stream = new PassThrough();
    const received: string[] = [];
    onUtf8Text({ stream, onText: (text) => received.push(text) });
    stream.end(Buffer.from(JAPANESE).subarray(0, 4));
    await new Promise((resolve) => stream.once("close", resolve));
    expect(received.join("")).toBe("日�");
  });

  it("passes strings through", async () => {
    const stream = new PassThrough({ objectMode: true });
    const received: string[] = [];
    onUtf8Text({ stream, onText: (text) => received.push(text) });
    stream.end("日本");
    await new Promise((resolve) => stream.once("close", resolve));
    expect(received.join("")).toBe("日本");
  });
});
