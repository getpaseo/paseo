import { describe, expect, it } from "vitest";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { installedPluginDescription, matchesInstalledQuery } from "./installed-tab";

const plugin: PluginListItem = {
  id: "acme/example",
  name: "Manifest name",
  description: "Manifest description",
  path: "/plugins/example",
  enabled: true,
  status: "running",
};

const listing: PluginListing = {
  id: "acme/example",
  name: "Listing name",
  description: "Listing description",
  translations: {
    ko: { name: "작업 도구", description: "작업 기록 정리" },
    "zh-CN": { name: "项目工具", description: "整理项目记录" },
  },
  categories: [],
  author: { github: "acme", name: "Jane" },
  repository: { url: "https://github.com/acme/example" },
  artifact: { kind: "git", commit: "a".repeat(40) },
  media: [],
  submittedAt: "2026-01-01T00:00:00Z",
  reviewedAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  publishedAt: "2026-01-01T00:00:00Z",
};

describe("installedPluginDescription", () => {
  it.each([
    ["ko", "작업 기록 정리"],
    ["ko-KR", "작업 기록 정리"],
    ["zh-CN", "整理项目记录"],
    ["en", "Listing description"],
    ["en-US", "Listing description"],
  ])("prefers the listing description for %s", (language, expectedDescription) => {
    expect(installedPluginDescription(plugin, listing, language)).toBe(expectedDescription);
  });

  it.each(["en", "en-US", "ko"])(
    "falls back to an unlisted plugin's description for %s",
    (language) => {
      expect(installedPluginDescription(plugin, undefined, language)).toBe(plugin.description);
      expect(
        installedPluginDescription({ ...plugin, description: undefined }, undefined, language),
      ).toBeUndefined();
    },
  );

  it("falls back to plugin.description when listing description is blank or whitespace", () => {
    const blankListing: PluginListing = {
      ...listing,
      description: "   ",
      translations: { ko: { name: "작업 도구", description: " \n\t " } },
    };
    expect(installedPluginDescription(plugin, blankListing, "en")).toBe(plugin.description);
    expect(installedPluginDescription(plugin, blankListing, "ko")).toBe(plugin.description);
  });
});

describe("matchesInstalledQuery", () => {
  it.each([
    ["ko", "작업 도구"],
    ["ko-KR", "기록 정리"],
    ["zh-CN", "项目工具"],
    ["zh-CN", "项目记录"],
  ])("matches localized listing text for %s", (language, query) => {
    expect(matchesInstalledQuery(plugin, listing, language, query)).toBe(true);
  });

  it.each([
    "acme/example",
    "manifest name",
    "MANIFEST NAME",
    "  Manifest Description  ",
    "",
    "   ",
  ])("matches manifest fields and empty queries with or without a listing: %s", (query) => {
    expect(matchesInstalledQuery(plugin, listing, "ko-KR", query)).toBe(true);
    expect(matchesInstalledQuery(plugin, undefined, "ko-KR", query)).toBe(true);
  });

  it.each([
    ["ko", "Listing name"],
    ["ko-KR", "listing description"],
    ["zh-CN", "Listing description"],
  ])("still matches canonical English listing fields when localized for %s", (language, query) => {
    expect(matchesInstalledQuery(plugin, listing, language, query)).toBe(true);
  });

  it("does not match unrelated text or translations outside the active locale", () => {
    expect(matchesInstalledQuery(plugin, listing, "ko", "unrelated")).toBe(false);
    expect(matchesInstalledQuery(plugin, listing, "ko", "Jane")).toBe(false);
    expect(matchesInstalledQuery(plugin, undefined, "ko", "작업 도구")).toBe(false);
    expect(matchesInstalledQuery(plugin, listing, "ko", "项目工具")).toBe(false);
    expect(matchesInstalledQuery(plugin, listing, "en-US", "작업 도구")).toBe(false);
  });
});
