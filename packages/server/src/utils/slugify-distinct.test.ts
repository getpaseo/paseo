import { describe, expect, it } from "vitest";

import { slugifyDistinct } from "./slugify-distinct.js";

describe("slugifyDistinct", () => {
  it.each([
    ["feature/Login Flow", "feature-login-flow"],
    ["dev", "dev"],
    ["---", ""],
  ])("leaves ASCII name %j as slugify returns it", (input, expected) => {
    expect(slugifyDistinct(input, "branch")).toBe(expected);
  });

  it("falls back to a labelled hash when no ASCII is left", () => {
    expect(slugifyDistinct("機能追加", "branch")).toMatch(/^branch-[0-9a-f]{8}$/);
    expect(slugifyDistinct("버그수정", "branch")).toMatch(/^branch-[0-9a-f]{8}$/);
  });

  it("keeps the ASCII prefix and separates names that only differ in non-ASCII text", () => {
    const login = slugifyDistinct("feat/ログイン", "branch");
    const settings = slugifyDistinct("feat/設定", "branch");

    expect(login).toMatch(/^feat-[0-9a-f]{8}$/);
    expect(settings).toMatch(/^feat-[0-9a-f]{8}$/);
    expect(login).not.toBe(settings);
  });

  it("is deterministic and treats composed and decomposed Unicode as the same name", () => {
    expect(slugifyDistinct("機能追加", "branch")).toBe(slugifyDistinct("機能追加", "branch"));
    // Hangul 한 as one syllable (NFC) and as three jamo (NFD, what macOS file names use).
    expect(slugifyDistinct("\ud55c", "branch")).toBe(
      slugifyDistinct("\u1112\u1161\u11ab", "branch"),
    );
  });

  it("stays a valid branch slug when the ASCII part is at the length limit", () => {
    const slug = slugifyDistinct(`${"a".repeat(80)}-日本`, "branch");

    expect(slug).toMatch(/^[a-z0-9-]+$/);
    expect(slug.length).toBeLessThanOrEqual(100);
  });
});
