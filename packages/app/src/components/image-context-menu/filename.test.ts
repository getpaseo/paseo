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

  test("falls back to the URI basename and strips query/hash fragments", () => {
    expect(suggestImageFileName("https://cdn.example.com/assets/chart.png?w=800#top")).toBe(
      "chart.png",
    );
    expect(suggestImageFileName("file:///Users/mo/Downloads/my%20shot.png")).toBe("my shot.png");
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
