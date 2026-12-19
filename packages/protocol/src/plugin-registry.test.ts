import { describe, expect, it } from "vitest";
import {
  PluginListingDetailSchema,
  PluginListingIndexSchema,
  PluginListingSchema,
  PluginRegistryIndexSchema,
  PublishedPluginDetailSchema,
  PublishedPluginSchema,
  normalizePluginFundingPlatform,
  pluginAuthorCount,
  pluginFirstMediaImage,
  pluginFundingLinks,
  pluginHasMediaUrl,
  pluginHealthScore,
  pluginHealthTone,
  pluginLocalizedMedia,
  pluginLocalizedOverview,
  pluginLocalizedText,
  pluginMediaKind,
  pluginReleasesUrl,
  pluginReportBugUrl,
  pluginReviewNoteCount,
  pluginReviewTone,
  pluginRevisionBadge,
  pluginRevisionDestinationKind,
  pluginRevisions,
  pluginSafeHttpsUrl,
  pluginSafeLinks,
  pluginScorecardGlance,
  selectRelatedPlugins,
} from "./plugin-registry.js";

describe("plugin media kind", () => {
  it.each([
    ["https://cdn.example.com/a/preview.png", "image"],
    ["https://cdn.example.com/a/preview.JPG", "image"],
    ["https://cdn.example.com/a/preview.jpeg", "image"],
    ["https://cdn.example.com/a/preview.webp", "image"],
    ["https://cdn.example.com/a/preview.gif", "image"],
    ["https://cdn.example.com/a/demo.mp4", "video"],
    ["https://cdn.example.com/a/demo.WebM", "video"],
    ["https://cdn.example.com/a/demo.mp4?raw=true#t=2", "video"],
    ["https://cdn.example.com/mp4/preview.png?format=mp4", "image"],
  ] as const)("reads %s as %s from its path extension", (url, kind) => {
    expect(pluginMediaKind(url)).toBe(kind);
  });
});

const LEGACY_PLUGIN = {
  id: "acme/theme",
  name: "Acme theme",
  description: "A dark theme.",
  categories: ["themes"],
  author: { github: "acme" },
  repository: { url: "https://github.com/acme/theme" },
  artifact: { kind: "git", remote: "https://github.com/acme/theme", commit: "a".repeat(40) },
  media: [],
  submittedAt: "2026-01-01T00:00:00.000Z",
  reviewedAt: "2026-01-02T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  publishedAt: "2026-01-02T00:00:00.000Z",
};
const LEGACY_INDEX = {
  schemaVersion: 1,
  registry: { name: "Paseo", url: "https://plugins.paseo.sh" },
  categories: [{ slug: "themes", label: "Themes" }],
  plugins: [LEGACY_PLUGIN],
  featured: [],
  generatedAt: "2026-01-02T00:00:00.000Z",
};

describe("plugin listing translations", () => {
  it("parses an index published before translations existed", () => {
    const index = PluginRegistryIndexSchema.parse(LEGACY_INDEX);
    expect(index.plugins[0].translations).toBeUndefined();
  });

  it("keeps per-language name and description, each optional", () => {
    const translations = { "zh-CN": { description: "深色主题。" } };
    const index = PluginRegistryIndexSchema.parse({
      ...LEGACY_INDEX,
      plugins: [{ ...LEGACY_PLUGIN, translations }],
    });
    expect(index.plugins[0].translations).toEqual(translations);
  });

  it("keeps optional per-language media arrays while older readers ignore them", () => {
    const translations = {
      "zh-CN": {
        description: "深色主题。",
        media: ["https://cdn.example.com/zh-preview.png", "https://cdn.example.com/zh-demo.mp4"],
      },
    };
    const index = PluginRegistryIndexSchema.parse({
      ...LEGACY_INDEX,
      plugins: [{ ...LEGACY_PLUGIN, translations }],
    });
    expect(index.plugins[0].translations).toEqual(translations);
  });

  it("keeps translated overviews on the detail document beside the English readme", () => {
    const detail = PublishedPluginDetailSchema.parse({
      ...LEGACY_PLUGIN,
      readme: "# Acme theme",
      overviewTranslations: { "zh-CN": "# Acme 主题" },
    });
    expect(detail.readme).toBe("# Acme theme");
    expect(detail.overviewTranslations).toEqual({ "zh-CN": "# Acme 主题" });
    expect(PublishedPluginDetailSchema.parse({ ...LEGACY_PLUGIN, readme: "" })).not.toHaveProperty(
      "overviewTranslations",
    );
  });

  it("resolves overview translations with exact, base-language, and English fallback", () => {
    const detail = {
      readme: "# Acme theme",
      overviewTranslations: {
        fr: "# Thème Acme",
        "zh-CN": "# Acme 主题",
        "en-US": "# Stray English override",
      },
    };
    expect(pluginLocalizedOverview(detail, "zh-CN")).toEqual({
      overview: "# Acme 主题",
      localized: true,
    });
    expect(pluginLocalizedOverview(detail, "fr-CA")).toEqual({
      overview: "# Thème Acme",
      localized: true,
    });
    expect(pluginLocalizedOverview(detail, "en-US")).toEqual({
      overview: "# Acme theme",
      localized: false,
    });
    expect(pluginLocalizedOverview(detail, "ja-JP")).toEqual({
      overview: "# Acme theme",
      localized: false,
    });
  });

  it("ignores blank overview entries and prototype keys", () => {
    const detail = {
      readme: "# Acme theme",
      overviewTranslations: {
        fr: "# Thème Acme",
        "fr-CA": "   \n\t ",
        ko: "   ",
      },
    };
    expect(pluginLocalizedOverview(detail, "fr-CA")).toEqual({
      overview: "# Thème Acme",
      localized: true,
    });
    expect(pluginLocalizedOverview(detail, "ko-KR")).toEqual({
      overview: "# Acme theme",
      localized: false,
    });
    expect(pluginLocalizedOverview(detail, "toString")).toEqual({
      overview: "# Acme theme",
      localized: false,
    });
    expect(pluginLocalizedOverview(detail, "constructor")).toEqual({
      overview: "# Acme theme",
      localized: false,
    });
  });

  it("still requires the English name and description", () => {
    const { name: _name, ...nameless } = LEGACY_PLUGIN;
    const result = PluginRegistryIndexSchema.safeParse({
      ...LEGACY_INDEX,
      plugins: [{ ...nameless, translations: { "zh-CN": { name: "Acme 主题" } } }],
    });
    expect(result.success).toBe(false);
  });
});

describe("plugin listings sent to apps", () => {
  it("keep a listing whose artifact kind or index version the app does not know", () => {
    const future = { ...LEGACY_PLUGIN, id: "acme/future", artifact: { kind: "oci", image: "x" } };
    const index = PluginListingIndexSchema.parse({
      ...LEGACY_INDEX,
      schemaVersion: 2,
      plugins: [LEGACY_PLUGIN, future],
    });
    expect(index.plugins.map((plugin) => plugin.artifact.kind)).toEqual(["git", "oci"]);
  });

  it("accepts future integer schemaVersion bumps on the registry index", () => {
    const index = PluginRegistryIndexSchema.parse({
      ...LEGACY_INDEX,
      schemaVersion: 2,
    });
    expect(index.schemaVersion).toBe(2);
    expect(
      PluginRegistryIndexSchema.safeParse({ ...LEGACY_INDEX, schemaVersion: 1.5 }).success,
    ).toBe(false);
  });

  it("parses scorecard, history, author enrichment, links, funding, and requirements optionally", () => {
    const detail = PluginListingDetailSchema.parse({
      ...LEGACY_PLUGIN,
      requirements: { paseo: ">=0.8.0" },
      author: {
        github: "acme",
        name: "Acme",
        bio: "Builds developer plugins.",
        website: "https://acme.dev",
      },
      links: [{ label: "Docs", url: "https://acme.dev/docs", icon: "book" }],
      funding: [{ platform: "github", url: "https://github.com/sponsors/acme" }],
      scorecardSummary: {
        health: { grade: "excellent" },
        review: { status: "passed", score: 4, noteCount: 0 },
      },
      readme: "# Acme theme",
      health: {
        grade: "excellent",
        summary: "Actively maintained.",
        signals: [
          { id: "hygiene", summary: "Overview, icon, and license present." },
          { id: "maintenance", summary: "Updated 4 days ago." },
          { id: "responsiveness", summary: "90% of issues closed." },
          { id: "adoption", summary: "1.4k installs." },
          { id: "custom-check", label: "Custom signal", summary: "Falls through cleanly." },
        ],
      },
      review: {
        status: "passed",
        score: 4,
        reviewedAt: "2026-11-27T00:00:00.000Z",
        reviewUrl: "https://github.com/getpaseo/plugins/pull/100",
        policyUrl: "https://example.com/review-policy",
        platforms: ["desktop", "web", "ios", "android"],
        notes: [],
        passed: [{ id: "integrity", summary: "Pinned artifact verified." }],
        capabilities: [
          {
            id: "cap.multi-host",
            label: "Multi-host access",
            summary: "Reads workspaces across connected hosts.",
            details: "Calls getPaseoClient(serverId) in src/client/store.ts.",
          },
        ],
      },
      history: [
        {
          label: "v1.0.0",
          kind: "git",
          commit: "a".repeat(40),
          tag: "v1.0.0",
          publishedAt: "2026-11-27T00:00:00.000Z",
          url: "https://github.com/acme/theme/releases/tag/v1.0.0",
          reviewUrl: "https://github.com/getpaseo/plugins/pull/100",
        },
      ],
    });
    expect(detail.health?.grade).toBe("excellent");
    expect(detail.health?.signals).toHaveLength(5);
    expect(detail.review?.capabilities).toHaveLength(1);
    expect(detail.history).toHaveLength(1);
    expect(detail.links?.[0].label).toBe("Docs");
    expect(detail.funding?.[0].platform).toBe("github");
  });

  it("keeps listings parseable when the registry introduces a new health grade or review status", () => {
    const index = PluginRegistryIndexSchema.parse({
      ...LEGACY_INDEX,
      plugins: [
        {
          ...LEGACY_PLUGIN,
          scorecardSummary: {
            health: { grade: "stale" },
            review: { status: "flagged", score: 1, noteCount: 2 },
          },
        },
      ],
    });
    expect(index.plugins[0].scorecardSummary?.health?.grade).toBe("stale");
    expect(index.plugins[0].scorecardSummary?.review?.status).toBe("flagged");
  });

  it("preserves requirements.app and artifact.tag across published and app listing schemas", () => {
    const gitWithTagAndApp = {
      ...LEGACY_PLUGIN,
      requirements: { paseo: ">=0.18.2", app: ">=0.12.0" },
      artifact: { ...LEGACY_PLUGIN.artifact, tag: "v1.2.3" },
    };

    const published = PublishedPluginSchema.parse(gitWithTagAndApp);
    expect(published.requirements).toEqual({ paseo: ">=0.18.2", app: ">=0.12.0" });
    expect(published.artifact).toMatchObject({ kind: "git", tag: "v1.2.3" });

    const publishedDetail = PublishedPluginDetailSchema.parse({
      ...gitWithTagAndApp,
      readme: "# Acme theme",
    });
    expect(publishedDetail.requirements).toEqual({ paseo: ">=0.18.2", app: ">=0.12.0" });
    expect(publishedDetail.artifact).toMatchObject({ kind: "git", tag: "v1.2.3" });

    const listing = PluginListingSchema.parse(gitWithTagAndApp);
    expect(listing.requirements).toEqual({ paseo: ">=0.18.2", app: ">=0.12.0" });
    expect(listing.artifact).toMatchObject({ kind: "git", tag: "v1.2.3" });
  });
});

describe("plugin registry helpers", () => {
  it("allows only https URLs for safe links", () => {
    expect(pluginSafeHttpsUrl("https://example.com/docs")).toBe("https://example.com/docs");
    expect(pluginSafeHttpsUrl("http://example.com")).toBeUndefined();
    expect(pluginSafeHttpsUrl("javascript:alert(1)")).toBeUndefined();
    expect(pluginSafeHttpsUrl(undefined)).toBeUndefined();
  });

  it("keeps all valid https action links and funding links without arbitrary caps", () => {
    const links = Array.from({ length: 7 }, (_, i) => ({
      label: `Link ${i + 1}`,
      url: `https://example.com/${i + 1}`,
    }));
    expect(
      pluginSafeLinks({
        links: [...links, { label: "Bad", url: "javascript:alert(1)" }],
      }),
    ).toHaveLength(7);

    expect(
      pluginFundingLinks({
        funding: [
          { platform: "github", url: "https://github.com/sponsors/acme" },
          { platform: "opencollective", url: "https://opencollective.com/acme", label: "OC" },
          { platform: "bad", url: "http://insecure.example.com" },
        ],
      }),
    ).toHaveLength(2);
  });

  it("normalizes funding platforms across aliases and URLs and deduplicates links", () => {
    expect(normalizePluginFundingPlatform("GITHUB", "https://github.com/sponsors/acme")).toBe(
      "github",
    );
    expect(normalizePluginFundingPlatform("KO_FI")).toBe("kofi");
    expect(normalizePluginFundingPlatform("BUY_ME_A_COFFEE")).toBe("buymeacoffee");
    expect(normalizePluginFundingPlatform("bmc")).toBe("buymeacoffee");
    expect(normalizePluginFundingPlatform("OPEN_COLLECTIVE")).toBe("opencollective");
    expect(normalizePluginFundingPlatform("patreon")).toBe("patreon");
    expect(normalizePluginFundingPlatform("polar.sh")).toBe("polar");
    expect(normalizePluginFundingPlatform("liberapay")).toBe("liberapay");
    expect(normalizePluginFundingPlatform("CUSTOM", "https://www.paypal.com/paypalme/acme")).toBe(
      "paypal",
    );
    expect(normalizePluginFundingPlatform(undefined, "https://paypal.me/acme")).toBe("paypal");
    expect(normalizePluginFundingPlatform("individual", "https://ko-fi.com/acme")).toBe("kofi");
    expect(normalizePluginFundingPlatform("CUSTOM", "https://ifdian.net/a/xrsec")).toBeUndefined();
    expect(
      normalizePluginFundingPlatform(undefined, "https://example.com/sponsor"),
    ).toBeUndefined();
    expect(
      normalizePluginFundingPlatform("constructor", "https://example.com/sponsor"),
    ).toBeUndefined();
    expect(normalizePluginFundingPlatform("toString", "https://ko-fi.com/acme")).toBe("kofi");

    expect(
      pluginFundingLinks({
        funding: [
          { platform: "GITHUB", url: "https://github.com/sponsors/Acme/", label: "  Sponsor  " },
          { platform: "github", url: "https://www.github.com/sponsors/acme" },
          { platform: "CUSTOM", url: "https://www.paypal.com/paypalme/acme" },
          { platform: "CUSTOM", url: "https://ifdian.net/a/xrsec" },
          { url: "https://buymeacoff.ee/acme", label: "   " },
          { url: "https://example.com/#/donate/alice" },
          { url: "https://example.com/#/donate/bob" },
          { url: "https://example.com:8443/donate" },
          { url: "https://example.com/donate" },
        ],
      }),
    ).toEqual([
      { url: "https://github.com/sponsors/Acme/", platform: "github", label: "Sponsor" },
      { url: "https://www.paypal.com/paypalme/acme", platform: "paypal" },
      { url: "https://ifdian.net/a/xrsec" },
      { url: "https://buymeacoff.ee/acme", platform: "buymeacoffee" },
      { url: "https://example.com/#/donate/alice" },
      { url: "https://example.com/#/donate/bob" },
      { url: "https://example.com:8443/donate" },
      { url: "https://example.com/donate" },
    ]);
  });

  it("never fabricates a passing review when scorecard data is absent", () => {
    expect(pluginScorecardGlance({})).toEqual({});
    expect(pluginReviewNoteCount({})).toBe(0);

    const glance = pluginScorecardGlance(
      { scorecardSummary: { health: { grade: "good" } } },
      {
        review: {
          status: "passed_with_notes",
          score: 3,
          notes: [{ id: "n1", summary: "Caveat" }],
          passed: [],
          capabilities: [],
        },
      },
    );
    expect(glance).toEqual({
      health: { grade: "good", score: 3, tone: "success" },
      review: { status: "passed_with_notes", score: 3, tone: "warning" },
    });
    expect(
      pluginReviewNoteCount(
        { scorecardSummary: { review: { status: "passed", score: 4, noteCount: 0 } } },
        {
          review: {
            status: "passed_with_notes",
            score: 3,
            notes: [{ id: "n1", summary: "Caveat" }],
            passed: [],
            capabilities: [],
          },
        },
      ),
    ).toBe(1);
    expect(pluginHealthScore("low")).toBe(1);
    expect(pluginHealthTone("fair")).toBe("warning");
    expect(pluginReviewTone("unreviewed")).toBe("danger");
  });

  it("derives GitHub issue and release URLs and classifies revisions from fields", () => {
    expect(pluginReportBugUrl("https://github.com/acme/monorepo/tree/HEAD/packages/theme")).toBe(
      "https://github.com/acme/monorepo/issues/new",
    );
    expect(pluginReleasesUrl("https://github.com/acme/monorepo/tree/HEAD/packages/theme")).toBe(
      "https://github.com/acme/monorepo/releases",
    );
    expect(pluginReportBugUrl("https://gitlab.com/acme/theme")).toBeUndefined();
    expect(pluginReleasesUrl("https://gitlab.com/acme/theme")).toBeUndefined();

    expect(pluginRevisionDestinationKind({ kind: "npm" })).toBe("npm");
    expect(
      pluginRevisionDestinationKind({ kind: "git", tag: "v1.0.0", commit: "a".repeat(40) }),
    ).toBe("release");
    expect(pluginRevisionDestinationKind({ kind: "git", commit: "a".repeat(40) })).toBe("commit");
    expect(pluginRevisionDestinationKind({ kind: "oci" })).toBe("source");
    expect(pluginRevisionBadge({ kind: "git", tag: "v1.0.0", commit: "1234567890" })).toBe(
      "git · 1234567",
    );
    expect(pluginRevisionBadge({ kind: "npm" })).toBe("npm");
    expect(
      pluginAuthorCount([{ id: "alice/a" }, { id: "alice/b" }, { id: "bob/c" }], "alice"),
    ).toBe(2);
  });

  it("ranks related plugins by shared categories, then author, then installs", () => {
    const current = { id: "alice/radar", categories: ["git", "sidebar"], installs: 500 };
    const candidates = [
      current,
      { id: "bob/theme", categories: ["themes"], installs: 5000 },
      { id: "alice/other", categories: ["themes"], installs: 10 },
      { id: "carol/git-ui", categories: ["git", "sidebar"], installs: 200 },
      { id: "dave/git-only", categories: ["git"], installs: 900 },
    ];
    expect(selectRelatedPlugins(candidates, current, 3).map((p) => p.id)).toEqual([
      "carol/git-ui",
      "dave/git-only",
      "alice/other",
    ]);
  });

  it("handles pluginAuthorCount edge cases without prefix collisions", () => {
    const plugins = [
      { id: "foo/a" },
      { id: "foo/b/nested" },
      { id: "foo" },
      { id: "foobar/a" },
      { id: "foo-bar/a" },
      { id: "fo/a" },
      { id: "" },
      { id: "/leading" },
      { id: "a/b/c" },
    ];

    const baselineCount = (list: readonly { id: string }[], owner: string) => {
      let count = 0;
      for (const item of list) {
        if (item.id.split("/")[0] === owner) count += 1;
      }
      return Math.max(count, 1);
    };

    expect(pluginAuthorCount([], "foo")).toBe(1);
    expect(pluginAuthorCount(plugins, "missing")).toBe(1);
    expect(pluginAuthorCount(plugins, "foo")).toBe(3);
    expect(pluginAuthorCount(plugins, "foobar")).toBe(1);
    expect(pluginAuthorCount(plugins, "")).toBe(2);
    expect(pluginAuthorCount(plugins, "a/b")).toBe(1);

    for (const owner of ["foo", "foobar", "foo-bar", "fo", "", "a", "a/b", "missing"]) {
      expect(pluginAuthorCount(plugins, owner)).toBe(baselineCount(plugins, owner));
    }
  });

  it("preserves exact scoring, tie-breaking, installsById overrides, and limit edge cases in selectRelatedPlugins", () => {
    interface Candidate {
      id: string;
      categories: readonly string[];
      installs?: number;
    }

    const baselineSelect = (
      plugins: readonly Candidate[],
      current: Candidate,
      limit = 6,
      installsById?: Record<string, number>,
    ) => {
      const currentCategories = new Set(current.categories);
      const currentOwner = current.id.split("/")[0];
      const scored = plugins
        .filter((candidate) => candidate.id !== current.id)
        .map((candidate, index) => {
          let sharedCategories = 0;
          for (const category of candidate.categories) {
            if (currentCategories.has(category)) sharedCategories += 1;
          }
          const sameOwner = candidate.id.split("/")[0] === currentOwner ? 1 : 0;
          const installs = installsById?.[candidate.id] ?? candidate.installs ?? 0;
          return {
            candidate,
            index,
            relevance: sharedCategories * 4 + sameOwner * 2,
            installs,
          };
        });
      scored.sort(
        (left, right) =>
          right.relevance - left.relevance ||
          right.installs - left.installs ||
          left.index - right.index,
      );
      return scored.slice(0, limit).map(({ candidate }) => candidate);
    };

    // Edge cases: empty list, only current, limit = 0 / 1 / >N / NaN / Infinity
    const current: Candidate = { id: "alice/core", categories: ["git", "git"], installs: 100 };
    expect(selectRelatedPlugins([], current)).toEqual([]);
    expect(selectRelatedPlugins([current], current)).toEqual([]);

    const edgeCandidates: Candidate[] = [
      current,
      { id: "alice/a", categories: ["git"], installs: 50 },
      { id: "alice/b", categories: ["git"], installs: 50 }, // exact tie with alice/a
      { id: "alice2/c", categories: ["git"], installs: 999 }, // owner prefix collision
      { id: "alice", categories: ["themes"], installs: 10 }, // no-slash same owner
      { id: "bob/dup", categories: ["git", "git"], installs: 1 }, // duplicate candidate category counts twice
      { id: "carol/zero-override", categories: ["git"], installs: 500 },
      { id: "dave/no-installs", categories: ["git"] },
    ];
    const installsById = {
      "carol/zero-override": 0, // 0 must override candidate.installs = 500
      "dave/no-installs": 120,
    };

    expect(selectRelatedPlugins(edgeCandidates, current, 0, installsById)).toEqual([]);
    expect(selectRelatedPlugins(edgeCandidates, current, -1, installsById)).toEqual([]);
    expect(selectRelatedPlugins(edgeCandidates, current, Number.NaN, installsById)).toEqual([]);

    for (const limit of [1, 2, 3, 6, 20, Number.POSITIVE_INFINITY]) {
      expect(selectRelatedPlugins(edgeCandidates, current, limit, installsById)).toEqual(
        baselineSelect(edgeCandidates, current, limit, installsById),
      );
    }

    // Deterministic equivalence across small/large limits (bounded top-K + fallback sort) and category cardinalities
    const owners = ["alice", "alice2", "bob", "carol", "dave", "eve", ""];
    const catPool = ["git", "themes", "sidebar", "ai", "terminal", "search", "notes"];
    const largePool: Candidate[] = [];
    for (let i = 0; i < 120; i += 1) {
      const owner = owners[i % owners.length];
      const catCount = i % 4;
      const categories: string[] = [];
      for (let j = 0; j < catCount; j += 1) {
        categories.push(catPool[(i * 3 + j * 2) % catPool.length]);
      }
      largePool.push({
        id: owner ? `${owner}/plugin-${i}` : `/plugin-${i}`,
        categories,
        installs: i % 5 === 0 ? undefined : ((i * 37) % 11) * 10,
      });
    }
    const largeInstalls: Record<string, number> = {};
    for (let i = 0; i < largePool.length; i += 3) {
      largeInstalls[largePool[i].id] = (i * 19) % 70;
    }

    const currents: Candidate[] = [
      { id: "alice/plugin-0", categories: [] },
      { id: "alice/plugin-7", categories: ["git"] },
      { id: "bob/plugin-2", categories: ["git", "themes"] },
      { id: "carol/plugin-3", categories: ["git", "themes", "ai", "search"] },
      { id: "/plugin-6", categories: ["notes", "notes"] },
    ];

    for (const cur of currents) {
      for (const limit of [0, 1, 6, 15, 64, 65, 100, 150]) {
        expect(selectRelatedPlugins(largePool, cur, limit)).toEqual(
          baselineSelect(largePool, cur, limit),
        );
        expect(selectRelatedPlugins(largePool, cur, limit, largeInstalls)).toEqual(
          baselineSelect(largePool, cur, limit, largeInstalls),
        );
      }
    }
  });

  it("falls back to current artifact pin when revision history is omitted", () => {
    const gitRevisions = pluginRevisions({
      artifact: { kind: "git", commit: "0123456789abcdef0123456789abcdef01234567" },
      repository: { url: "https://github.com/acme/theme" },
      updatedAt: "2026-11-27T00:00:00.000Z",
    });
    expect(gitRevisions).toEqual([
      {
        label: "0123456",
        kind: "git",
        commit: "0123456789abcdef0123456789abcdef01234567",
        publishedAt: "2026-11-27T00:00:00.000Z",
        url: "https://github.com/acme/theme/commit/0123456789abcdef0123456789abcdef01234567",
      },
    ]);
  });

  it("resolves localized listing text and media with exact -> base tag -> default fallback and keeps English default", () => {
    const enImg = "https://cdn.example.com/en-1.png";
    const enVid = "https://cdn.example.com/en-demo.mp4";
    const zhCnImg = "https://cdn.example.com/zh-cn.png";
    const frImg = "https://cdn.example.com/fr.png";
    const frCaVid = "https://cdn.example.com/fr-ca.mp4";
    const translated = {
      ...LEGACY_PLUGIN,
      media: [enVid, enImg],
      translations: {
        en: {
          name: "Ignored English",
          description: "Ignored description",
          media: ["https://cdn.example.com/should-not-win.png"],
        },
        "zh-CN": { name: "简体名称", media: [zhCnImg] },
        fr: { name: "Français", media: [frImg] },
        "fr-CA": { media: [frCaVid] },
        ja: { description: "日本語", media: [] },
      },
    };

    expect(pluginLocalizedText(translated, "en")).toEqual({
      name: "Acme theme",
      description: "A dark theme.",
    });
    expect(pluginLocalizedText(translated, "en-US")).toEqual({
      name: "Acme theme",
      description: "A dark theme.",
    });
    expect(pluginLocalizedText(translated, "fr-CA")).toEqual({
      name: "Français",
      description: "A dark theme.",
    });

    expect(pluginLocalizedMedia(translated, "en")).toEqual([enVid, enImg]);
    expect(pluginLocalizedMedia(translated, "en-US")).toEqual([enVid, enImg]);
    expect(pluginLocalizedMedia(translated, "zh-CN")).toEqual([zhCnImg]);
    expect(pluginLocalizedMedia(translated, "fr-BE")).toEqual([frImg]);
    expect(pluginLocalizedMedia(translated, "ja")).toEqual([enVid, enImg]);
    expect(pluginLocalizedMedia(translated, "ko")).toEqual([enVid, enImg]);
    expect(
      pluginLocalizedMedia(
        {
          ...LEGACY_PLUGIN,
          media: [enImg],
          translations: {
            "zh-CN": { media: [] },
            zh: { media: [zhCnImg] },
          },
        },
        "zh-CN",
      ),
    ).toEqual([enImg]);

    expect(pluginFirstMediaImage({ plugin: translated, locale: "en" })).toBe(enImg);
    expect(pluginFirstMediaImage({ plugin: translated, locale: "zh-CN" })).toBe(zhCnImg);
    expect(pluginFirstMediaImage({ plugin: translated, locale: "fr-CA" })).toBe(enImg);
    expect(
      pluginFirstMediaImage({
        plugin: {
          ...LEGACY_PLUGIN,
          media: [enImg],
          translations: { "zh-CN": { media: ["data:image/png;base64,AAAA", zhCnImg] } },
        },
        locale: "zh-CN",
        isAllowedUrl: (url) => url.startsWith("https://"),
      }),
    ).toBe(zhCnImg);
    expect(
      pluginFirstMediaImage({
        plugin: {
          ...LEGACY_PLUGIN,
          media: [enImg],
          translations: { "zh-CN": { media: ["./relative.png"] } },
        },
        locale: "zh-CN",
        isAllowedUrl: (url) => url.startsWith("https://"),
      }),
    ).toBe(enImg);

    expect(pluginHasMediaUrl(translated, enImg)).toBe(true);
    expect(pluginHasMediaUrl(translated, zhCnImg)).toBe(true);
    expect(pluginHasMediaUrl(translated, frCaVid)).toBe(true);
    expect(pluginHasMediaUrl(translated, "https://cdn.example.com/other.png")).toBe(false);
  });
});
