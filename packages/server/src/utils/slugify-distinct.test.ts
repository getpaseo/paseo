import { describe, expect, it } from "vitest";

import { slugifyDistinct } from "./slugify-distinct.js";

describe("slugifyDistinct", () => {
  it.each([
    ["feature/Login Flow", "feature-login-flow"],
    ["dev", "dev"],
    ["---", ""],
  ])("leaves ASCII name %j as slugify returns it", (input, expected) => {
    expect(slugifyDistinct({ input, fallback: "branch" })).toBe(expected);
  });

  it("falls back to a labelled hash when no ASCII is left", () => {
    expect(slugifyDistinct({ input: "機能追加", fallback: "branch" })).toMatch(
      /^branch-[0-9a-f]{8}$/,
    );
    expect(slugifyDistinct({ input: "버그수정", fallback: "branch" })).toMatch(
      /^branch-[0-9a-f]{8}$/,
    );
  });

  it("keeps the ASCII prefix and separates names that only differ in non-ASCII text", () => {
    const login = slugifyDistinct({ input: "feat/ログイン", fallback: "branch" });
    const settings = slugifyDistinct({ input: "feat/設定", fallback: "branch" });

    expect(login).toMatch(/^feat-[0-9a-f]{8}$/);
    expect(settings).toMatch(/^feat-[0-9a-f]{8}$/);
    expect(login).not.toBe(settings);
  });

  it("is deterministic and treats composed and decomposed Unicode as the same name", () => {
    expect(slugifyDistinct({ input: "機能追加", fallback: "branch" })).toBe(
      slugifyDistinct({ input: "機能追加", fallback: "branch" }),
    );
    // Hangul 한 as one syllable (NFC) and as three jamo (NFD, what macOS file names use).
    expect(slugifyDistinct({ input: "\ud55c", fallback: "branch" })).toBe(
      slugifyDistinct({ input: "\u1112\u1161\u11ab", fallback: "branch" }),
    );
  });

  it("stays a valid branch slug when the ASCII part is at the length limit", () => {
    const slug = slugifyDistinct({ input: `${"a".repeat(80)}-日本`, fallback: "branch" });

    expect(slug).toMatch(/^[a-z0-9-]+$/);
    expect(slug.length).toBeLessThanOrEqual(100);
  });
});
