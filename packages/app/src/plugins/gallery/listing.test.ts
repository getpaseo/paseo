import { describe, expect, it } from "vitest";
import type {
  PluginListingDetail,
  PluginListingIndex,
  PluginListing,
} from "@getpaseo/protocol/plugin-registry";
import {
  ALL_CATEGORIES,
  featuredListings,
  filterDirectory,
  formatInstallCount,
  listingFirstImage,
  listingImages,
  listingOverview,
  listingText,
  pluginIcon,
} from "./listing";

function listing(id: string, overrides: Partial<PluginListing> = {}): PluginListing {
  return {
    id,
    name: id.split("/")[1] ?? id,
    description: `${id} description`,
    categories: [],
    author: { github: id.split("/")[0] ?? id },
    repository: { url: `https://github.com/${id}` },
    artifact: { kind: "git", remote: `https://github.com/${id}.git`, commit: "a".repeat(40) },
    media: [],
    submittedAt: "2026-01-01T00:00:00Z",
    reviewedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    publishedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  } as PluginListing;
}

function directory(plugins: PluginListing[], featured: string[] = []): PluginListingIndex {
  return {
    schemaVersion: 1,
    registry: { name: "Paseo", url: "https://plugins.paseo.sh" },
    categories: [{ slug: "git", label: "Git" }],
    plugins,
    featured,
    generatedAt: "2026-01-01T00:00:00Z",
  };
}

const ids = (listings: PluginListing[]) => listings.map((entry) => entry.id);

describe("filterDirectory", () => {
  const index = directory([
    listing("acme/zeta", { installs: 5, updatedAt: "2026-03-01T00:00:00Z", categories: ["git"] }),
    listing("acme/alpha", { installs: 50, updatedAt: "2026-01-01T00:00:00Z" }),
    listing("other/beta", {
      name: "Beta Review",
      author: { github: "other", name: "Jane" },
      description: "Inspect large videos and diffs",
      updatedAt: "2026-02-01T00:00:00Z",
      translations: {
        fr: { name: "Bêta", description: "Revue de code" },
        ko: { name: "베타 도구", description: "코드와 영상 확인" },
      },
    }),
  ]);

  it("orders by installs, recency or name", () => {
    const all = { query: "", category: ALL_CATEGORIES };
    expect(ids(filterDirectory(index, { ...all, sort: "popular" }, "en"))).toEqual([
      "acme/alpha",
      "acme/zeta",
      "other/beta",
    ]);
    expect(ids(filterDirectory(index, { ...all, sort: "recent" }, "en"))).toEqual([
      "acme/zeta",
      "other/beta",
      "acme/alpha",
    ]);
    expect(ids(filterDirectory(index, { ...all, sort: "name" }, "en"))).toEqual([
      "acme/alpha",
      "other/beta",
      "acme/zeta",
    ]);
  });

  it("keeps only the chosen category", () => {
    expect(
      ids(filterDirectory(index, { query: "", category: "git", sort: "popular" }, "en")),
    ).toEqual(["acme/zeta"]);
  });

  it("matches the query against the author, English listing, and active translation", () => {
    const search = (query: string, language: string) =>
      ids(filterDirectory(index, { query, category: ALL_CATEGORIES, sort: "name" }, language));
    expect(search("  ACME ", "en")).toEqual(["acme/alpha", "acme/zeta"]);
    expect(search("revue", "fr-CA")).toEqual(["other/beta"]);
    expect(search("Jane", "ko")).toEqual(["other/beta"]);
    expect(search("large videos", "ko-KR")).toEqual(["other/beta"]);
    expect(search("beta review", "ko-KR")).toEqual(["other/beta"]);
    expect(search("영상 확인", "ko-KR")).toEqual(["other/beta"]);
    expect(search("large videos", "fr-CA")).toEqual(["other/beta"]);
    expect(search("revue", "ko-KR")).toEqual([]);
    expect(search("revue", "en")).toEqual([]);
  });
});

describe("listing presentation", () => {
  it("falls back from a regional language to its base translation, then English", () => {
    const entry = listing("other/beta", { translations: { fr: { name: "Bêta" } } });
    expect(listingText(entry, "fr-CA")).toEqual({
      name: "Bêta",
      description: "other/beta description",
    });
    expect(listingText(entry, "ja").name).toBe("beta");
  });

  it("resolves overview translations from regional locale to base language, then trimmed English readme", () => {
    const detail = {
      ...listing("other/beta"),
      readme: "  # Beta\n\nEnglish body\n  ",
      overviewTranslations: {
        fr: "  # Bêta\n\nTexte français\n  ",
        "en-US": "# Stray override",
      },
    } as PluginListingDetail;
    expect(listingOverview(detail, "fr-CA")).toBe("# Bêta\n\nTexte français");
    expect(listingOverview(detail, "en-US")).toBe("# Beta\n\nEnglish body");
    expect(listingOverview(detail, "ja-JP")).toBe("# Beta\n\nEnglish body");
    expect(
      listingOverview(
        { ...detail, overviewTranslations: { fr: "# Bêta", "fr-CA": "  " } },
        "fr-CA",
      ),
    ).toBe("# Bêta");
    expect(listingOverview(detail, "toString")).toBe("# Beta\n\nEnglish body");
  });

  it("formats install counts compactly", () => {
    expect([999, 1000, 1149, 9950, 12_400].map(formatInstallCount)).toEqual([
      "999",
      "1k",
      "1.1k",
      "9.9k",
      "12k",
    ]);
  });

  it("shows images and leaves videos out", () => {
    const entry = listing("acme/alpha", {
      media: ["https://cdn.test/a.png", "https://cdn.test/demo.mp4", "https://cdn.test/b.webp"],
    });
    expect(listingImages(entry, "en")).toEqual([
      "https://cdn.test/a.png",
      "https://cdn.test/b.webp",
    ]);
  });

  it("resolves localized images and card thumbnails for the active app locale", () => {
    const entry = listing("acme/alpha", {
      media: ["https://cdn.test/en.png", "https://cdn.test/en-demo.mp4"],
      translations: {
        en: { name: "Ignored", media: ["https://cdn.test/wrong-en.png"] },
        "zh-CN": { media: ["https://cdn.test/zh-demo.mp4", "https://cdn.test/zh.png"] },
        fr: { media: ["https://cdn.test/fr.png"] },
        ja: { media: ["https://cdn.test/ja-demo.mp4"] },
        ko: { media: [] },
      },
    });

    expect(listingText(entry, "en").name).toBe("alpha");
    expect(listingImages(entry, "en")).toEqual(["https://cdn.test/en.png"]);
    expect(listingImages(entry, "en-US")).toEqual(["https://cdn.test/en.png"]);
    expect(listingImages(entry, "zh-CN")).toEqual(["https://cdn.test/zh.png"]);
    expect(listingImages(entry, "fr-CA")).toEqual(["https://cdn.test/fr.png"]);
    expect(listingImages(entry, "ja")).toEqual(["https://cdn.test/en.png"]);
    expect(listingImages(entry, "ko")).toEqual(["https://cdn.test/en.png"]);

    expect(listingFirstImage(entry, "en")).toBe("https://cdn.test/en.png");
    expect(listingFirstImage(entry, "zh-CN")).toBe("https://cdn.test/zh.png");
    expect(listingFirstImage(entry, "ja")).toBe("https://cdn.test/en.png");
    expect(listingFirstImage(entry, "fr-CA")).toBe("https://cdn.test/fr.png");
  });

  it("features listed plugins in the maintainer's order and skips unlisted ones", () => {
    const index = directory(
      [listing("acme/alpha"), listing("acme/zeta")],
      ["acme/zeta", "gone/plugin", "acme/alpha"],
    );
    expect(ids(featuredListings(index))).toEqual(["acme/zeta", "acme/alpha"]);
  });
});

describe("pluginIcon", () => {
  const installed = {
    id: "example",
    path: "/plugins/example",
    enabled: true,
    status: "running",
    icon: "assets/icon.png",
    iconDataUrl: "data:image/png;base64,AAAA",
  } as const;

  it("prefers the directory's icon", () => {
    expect(
      pluginIcon(installed, listing("acme/example", { icon: "https://example.com/icon.png" })),
    ).toBe("https://example.com/icon.png");
  });

  it("falls back to the installed manifest's icon", () => {
    expect(pluginIcon(installed, undefined)).toBe("data:image/png;base64,AAAA");
    expect(pluginIcon(installed, listing("acme/example"))).toBe("data:image/png;base64,AAAA");
  });

  it("has no icon when neither has one", () => {
    expect(pluginIcon({ ...installed, iconDataUrl: undefined }, undefined)).toBeUndefined();
    expect(pluginIcon(undefined, undefined)).toBeUndefined();
  });
});
