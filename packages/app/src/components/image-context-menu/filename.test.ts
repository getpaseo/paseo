import { describe, expect, test } from "vitest";
import { suggestImageFileName } from "./filename";

describe("suggestImageFileName", () => {
  test("prefers the original path or filename over cached file URIs", () => {
    expect(suggestImageFileName("file:///cache/9d4f1a.png", "shots/report.png")).toBe("report.png");
    expect(suggestImageFileName("file:///cache/9d4f1a.png", "C:\\tmp\\diagram.jpeg")).toBe(
      "diagram.jpeg",
    );
    expect(suggestImageFileName("file:///cache/9d4f1a.png", "photo.webp")).toBe("photo.webp");
  });

  test("preserves literal #, ?, and % sequences in filenames and local paths", () => {
    expect(suggestImageFileName("file:///cache/9d4f1a.png", "shots/plot#2.png")).toBe("plot#2.png");
    expect(suggestImageFileName("file:///cache/9d4f1a.png", "plot%20B.png")).toBe("plot%20B.png");
    expect(suggestImageFileName("file:///cache/9d4f1a.png", "why?.png")).toBe("why?.png");
  });

  test("parses URL sources by stripping query/hash fragments and decoding percent-encoding", () => {
    expect(suggestImageFileName("https://cdn.example.com/assets/chart.png?w=800#top")).toBe(
      "chart.png",
    );
    expect(suggestImageFileName("file:///Users/mo/Downloads/my%20shot.png")).toBe("my shot.png");
    expect(
      suggestImageFileName(
        "file:///cache/9d4f1a.png",
        "https://cdn.example.com/shots/my%20chart.png?token=abc#v1",
      ),
    ).toBe("my chart.png");
  });

  test("returns null for data URIs, roots, or trailing slashes without an original name", () => {
    expect(suggestImageFileName("data:image/png;base64,iVBORw0KGgo=")).toBeNull();
    expect(suggestImageFileName("https://example.com")).toBeNull();
    expect(suggestImageFileName("https://example.com/images/")).toBeNull();
    expect(suggestImageFileName("data:image/png;base64,iVBORw0KGgo=", "inline.png")).toBe(
      "inline.png",
    );
  });
});
