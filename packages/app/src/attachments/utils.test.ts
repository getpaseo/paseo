import { describe, expect, it } from "vitest";
import { fileUriToPath as gpuiPathOf } from "../../gpui/adapters/file-uri";
import {
  createImageSourceCacheKey,
  createPreviewAttachmentId,
  fileUriToPath,
  localFileSourceToPath,
  parseDataUrl,
  parseImageDataUrl,
  pathToFileUri,
} from "./utils";

describe("pathToFileUri", () => {
  it("converts POSIX absolute paths to file URIs", () => {
    expect(pathToFileUri("/home/user/file.txt")).toBe("file:///home/user/file.txt");
  });

  it("converts Windows drive-letter paths to file URIs", () => {
    expect(pathToFileUri("C:\\Users\\file.txt")).toBe("file:///C:/Users/file.txt");
  });

  it("converts UNC paths to host-based file URIs", () => {
    expect(pathToFileUri("\\\\server\\share\\dir")).toBe("file://server/share/dir");
  });

  it("passes through file URIs unchanged", () => {
    expect(pathToFileUri("file:///already/uri")).toBe("file:///already/uri");
  });

  it("passes through relative paths unchanged", () => {
    expect(pathToFileUri("relative/path")).toBe("relative/path");
  });

  it.each([
    ["/tmp/My%20Report.pdf", "file:///tmp/My%2520Report.pdf"],
    ["/tmp/issue #1?.png", "file:///tmp/issue %231%3F.png"],
    ["C:\\Users\\me\\My%20Report.pdf", "file:///C:/Users/me/My%2520Report.pdf"],
    ["\\\\server\\share\\100% #1.pdf", "file://server/share/100%25 %231.pdf"],
  ])("escapes what a URI would read differently in %s", (path, uri) => {
    expect(pathToFileUri(path)).toBe(uri);
  });

  it("does not encode an existing file URI again", () => {
    expect(pathToFileUri("file:///tmp/My%20Report.pdf")).toBe("file:///tmp/My%20Report.pdf");
  });
});

const RESERVED_NAMES = [
  "My%20Report.pdf",
  "100%25.txt",
  "100% done.txt",
  "issue #1.txt",
  "why?.txt",
  "Screenshot 2026-12-22 at 19.32.24.png",
  "café 日本.png",
];

describe("file path round trip", () => {
  it.each(RESERVED_NAMES)("returns a POSIX path naming %s", (name) => {
    const path = `/tmp/${name}`;

    expect(fileUriToPath(pathToFileUri(path))).toBe(path);
    expect(gpuiPathOf(pathToFileUri(path))).toBe(path);
  });

  it.each(RESERVED_NAMES)("returns a Windows drive path naming %s", (name) => {
    const uri = pathToFileUri(`C:\\Users\\me\\${name}`);

    expect(fileUriToPath(uri)).toBe(`C:/Users/me/${name}`);
    expect(gpuiPathOf(uri)).toBe(`C:/Users/me/${name}`);
  });

  it.each(RESERVED_NAMES)("returns a UNC path naming %s", (name) => {
    const path = `\\\\server\\share\\${name}`;

    expect(fileUriToPath(pathToFileUri(path))).toBe(path);
  });
});

describe("fileUriToPath", () => {
  it("converts Windows drive-letter file URIs back to paths", () => {
    expect(fileUriToPath("file:///C:/Users/file.txt")).toBe("C:/Users/file.txt");
  });

  it("converts host-based file URIs back to UNC paths", () => {
    expect(fileUriToPath("file://server/share/shot%231.png")).toBe("\\\\server\\share\\shot#1.png");
  });
});

describe("localFileSourceToPath", () => {
  it.each([
    "https://example.com/image%20name.png",
    "data:image/png;base64,abc%20",
    "blob:https://example.com/image%20name",
  ])("preserves a direct Markdown image URI: %s", (source) => {
    expect(localFileSourceToPath(source, { decodeHref: true })).toBe(source);
  });

  it("preserves malformed percent escapes rather than throwing", () => {
    expect(localFileSourceToPath("/tmp/100%.png", { decodeHref: true })).toBe("/tmp/100%.png");
  });

  it("decodes markdown-encoded Windows drive-letter paths", () => {
    expect(localFileSourceToPath("C:%5CUsers%5Cfile.txt")).toBe("C:/Users/file.txt");
  });

  it("preserves literal percent sequences in plain local paths", () => {
    expect(localFileSourceToPath("/tmp/image%20with%20literal%20percent.png")).toBe(
      "/tmp/image%20with%20literal%20percent.png",
    );
  });
});

describe("parseDataUrl", () => {
  it("accepts base64 data URLs with media-type parameters", () => {
    expect(parseDataUrl("data:image/png;charset=utf-8;name=preview;base64,AAECAw==")).toEqual({
      mimeType: "image/png",
      base64: "AAECAw==",
    });
  });

  it("rejects non-base64 data URLs", () => {
    expect(() => parseDataUrl("data:image/png,not-base64")).toThrow(
      "Attachment data URL is not base64 encoded.",
    );
  });
});

describe("parseImageDataUrl", () => {
  it("returns a compact cache key for image data URLs", () => {
    const dataUrl = `data:image/png;base64,${"a".repeat(512)}`;

    expect(parseImageDataUrl(dataUrl)).toMatchObject({
      mimeType: "image/png",
      base64: "a".repeat(512),
    });
    expect(createImageSourceCacheKey(dataUrl)).toMatch(/^data-image:image\/png:512:/);
    expect(createImageSourceCacheKey(dataUrl)).not.toContain("a".repeat(128));
  });

  it("ignores non-image data URLs", () => {
    expect(parseImageDataUrl("data:text/plain;base64,SGVsbG8=")).toBeNull();
  });

  it("ignores SVG data URLs", () => {
    expect(parseImageDataUrl("data:image/svg+xml;base64,PHN2ZyAvPg==")).toBeNull();
  });

  it("distinguishes image data that differs only in the middle", () => {
    const prefix = "a".repeat(64);
    const suffix = "z".repeat(64);
    const first = `data:image/png;base64,${prefix}${"b".repeat(256)}${suffix}`;
    const second = `data:image/png;base64,${prefix}${"c".repeat(256)}${suffix}`;

    expect(createImageSourceCacheKey(first)).not.toBe(createImageSourceCacheKey(second));
  });

  it("gives equal-length preview content distinct attachment identities", () => {
    expect(
      createPreviewAttachmentId({
        mimeType: "image/png",
        contentLength: 512,
        contentKey: "first-content",
      }),
    ).not.toBe(
      createPreviewAttachmentId({
        mimeType: "image/png",
        contentLength: 512,
        contentKey: "second-content",
      }),
    );
  });
});
