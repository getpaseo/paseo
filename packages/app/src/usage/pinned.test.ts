import { describe, expect, it } from "vitest";
import { DEFAULT_USAGE_PREFERENCES, type UsagePreferences } from "./preferences";
import {
  choosePinnedUsageLayout,
  resolvePinnedUsage,
  type PinnedUsageSource,
  type PinnedUsageWindow,
} from "./pinned";
import type { UsageReportEntry, UsageWindow } from "./types";

function report(input: {
  sourceId: string;
  sourceLabel: string;
  account?: string;
  icon?: string;
  windows: UsageWindow[];
}): UsageReportEntry {
  return {
    id: `${input.sourceId}:${input.account ?? "default"}`,
    account: input.account ? { label: input.account } : {},
    fetchedAt: "2026-01-01T00:00:00.000Z",
    sourceId: input.sourceId,
    sourceLabel: input.sourceLabel,
    ...(input.icon ? { icon: input.icon } : {}),
    report: { status: "available", windows: input.windows },
  };
}

const claude = report({
  sourceId: "claude",
  sourceLabel: "Claude",
  icon: "<svg/>",
  windows: [
    { id: "five-hour", label: "Session", shortLabel: "5h", usedPct: 31 },
    { id: "weekly", label: "Weekly", shortLabel: "wk", usedPct: 80 },
  ],
});
const codex = report({
  sourceId: "codex",
  sourceLabel: "Codex",
  windows: [{ id: "weekly", label: "Weekly", remainingPct: 88 }],
});

function windows(reports: UsageReportEntry[], prefs: UsagePreferences): PinnedUsageWindow[] {
  return resolvePinnedUsage(reports, prefs).flatMap((source) => source.windows);
}

function preferences(
  pinned: UsagePreferences["pins"],
  displayAs: UsagePreferences["displayAs"] = "used",
): UsagePreferences {
  return { ...DEFAULT_USAGE_PREFERENCES, displayAs, pins: pinned };
}

describe("choosePinnedUsageLayout", () => {
  const widths = { labelsWidth: 200, compactWidth: 200, percentsWidth: 120, windowCount: 2 };

  it("shows meters only when every window's meter fits beside the labels", () => {
    expect(choosePinnedUsageLayout({ ...widths, available: 240 })).toBe("meters");
    expect(choosePinnedUsageLayout({ ...widths, available: 239 })).toBe("labels");
  });

  it("drops the labels before it lets the line overflow", () => {
    expect(choosePinnedUsageLayout({ ...widths, available: 199 })).toBe("percents");
  });

  it("uses compact period shorthands when full labels overflow but compact labels fit", () => {
    const scoped = { labelsWidth: 485, compactWidth: 388, percentsWidth: 268, windowCount: 6 };
    expect(choosePinnedUsageLayout({ ...scoped, available: 485 })).toBe("labels");
    expect(choosePinnedUsageLayout({ ...scoped, available: 399 })).toBe("compact");
    expect(choosePinnedUsageLayout({ ...scoped, available: 388 })).toBe("compact");
    expect(choosePinnedUsageLayout({ ...scoped, available: 387 })).toBe("percents");
  });

  it("skips compact mode when no window has a compact label", () => {
    const noPeriod = { labelsWidth: 220, compactWidth: 120, percentsWidth: 120, windowCount: 2 };
    expect(choosePinnedUsageLayout({ ...noPeriod, available: 180 })).toBe("percents");
  });

  it("shows labels until the widths are measured", () => {
    expect(choosePinnedUsageLayout({ ...widths, available: null })).toBe("labels");
    expect(choosePinnedUsageLayout({ ...widths, available: 999, labelsWidth: null })).toBe(
      "labels",
    );
    expect(choosePinnedUsageLayout({ ...widths, available: 999, compactWidth: null })).toBe(
      "labels",
    );
  });
});

describe("resolvePinnedUsage", () => {
  it("defaults to source-wide pins collected from each account", () => {
    const work = report({
      sourceId: "claude",
      sourceLabel: "Claude",
      account: "work",
      windows: [
        { id: "empty", label: "Empty" },
        { id: "weekly", label: "Weekly", usedPct: 90 },
      ],
    });
    const empty = report({
      sourceId: "empty",
      sourceLabel: "Empty",
      windows: [{ id: "empty", label: "Empty" }],
    });
    expect(
      windows([claude, codex, work, empty], preferences(null)).map((item) => [
        item.key,
        item.percentText,
      ]),
    ).toEqual([
      ["claude:default/five-hour", "31%"],
      ["claude:default/weekly", "80%"],
      ["claude:work/weekly", "90%"],
      ["codex:default/weekly", "12%"],
    ]);
  });

  it("pins replace defaults, and removing all pins restores defaults", () => {
    const reports = [claude, codex];
    expect(
      windows(reports, preferences([{ sourceId: "claude", windowId: "weekly" }])).map(
        (item) => item.key,
      ),
    ).toEqual(["claude:default/weekly"]);
    expect(windows(reports, preferences(null)).map((item) => item.key)).toEqual([
      "claude:default/five-hour",
      "codex:default/weekly",
    ]);
  });

  it("lists pinned windows in card order, not pin order", () => {
    const work = report({
      sourceId: "claude",
      sourceLabel: "Claude",
      account: "work",
      windows: [{ id: "weekly", label: "Weekly", usedPct: 90 }],
    });
    const sources = resolvePinnedUsage(
      [claude, codex, work],
      preferences([
        { sourceId: "claude", windowId: "weekly" },
        { sourceId: "codex", windowId: "weekly" },
        { sourceId: "claude", windowId: "five-hour" },
      ]),
    );

    const windowKeys = (source: PinnedUsageSource) => source.windows.map((window) => window.key);
    expect(sources.map((source) => [source.key, windowKeys(source)])).toEqual([
      ["claude:default", ["claude:default/five-hour", "claude:default/weekly"]],
      ["claude:work", ["claude:work/weekly"]],
      ["codex:default", ["codex:default/weekly"]],
    ]);
    expect(sources[0]).toEqual({
      key: "claude:default",
      icon: "<svg/>",
      hasError: false,
      windows: [
        {
          key: "claude:default/five-hour",
          label: "Claude Session 31% used",
          shortLabel: "5h",
          compactLabel: "5h",
          percent: 31,
          percentText: "31%",
          tone: "default",
        },
        {
          key: "claude:default/weekly",
          label: "Claude Weekly 80% used",
          shortLabel: "wk",
          compactLabel: "wk",
          percent: 80,
          percentText: "80%",
          tone: "warning",
        },
      ],
    });
  });

  it("follows the arranged card order, even when it separates a source's accounts", () => {
    const work = report({
      sourceId: "claude",
      sourceLabel: "Claude",
      account: "work",
      windows: [{ id: "weekly", label: "Weekly", usedPct: 90 }],
    });
    const sources = resolvePinnedUsage([claude, codex, work], {
      ...preferences([
        { sourceId: "claude", windowId: "weekly" },
        { sourceId: "codex", windowId: "weekly" },
      ]),
      cardOrder: ["claude:default", "codex:default", "claude:work"],
    });

    expect(sources.map((source) => source.key)).toEqual([
      "claude:default",
      "codex:default",
      "claude:work",
    ]);
  });

  it("names a window by its label when the source gives no short label", () => {
    const items = windows([codex], preferences([{ sourceId: "codex", windowId: "weekly" }]));

    expect(items.map((item) => item.shortLabel)).toEqual(["Weekly"]);
  });

  it("defaults to every window the source marks as summary, when it marks any", () => {
    const marked = report({
      sourceId: "claude",
      sourceLabel: "Claude",
      windows: [
        { id: "five-hour", label: "Session", shortLabel: "5h", usedPct: 31, summary: true },
        { id: "weekly", label: "Weekly", shortLabel: "wk", usedPct: 80, summary: true },
        { id: "weekly-fable", label: "Weekly · Fable", usedPct: 8 },
      ],
    });

    expect(windows([marked, codex], preferences(null)).map((item) => item.key)).toEqual([
      "claude:default/five-hour",
      "claude:default/weekly",
      "codex:default/weekly",
    ]);
  });

  it("keeps an empty short label empty, for a percent that needs no name", () => {
    const opencode = report({
      sourceId: "opencode",
      sourceLabel: "OpenCode Go",
      windows: [{ id: "rolling", label: "Rolling", shortLabel: "", usedPct: 21 }],
    });
    const items = windows([opencode], preferences(null));

    expect(items.map((item) => item.shortLabel)).toEqual([""]);
    expect(items.map((item) => item.compactLabel)).toEqual([""]);
  });

  it("extracts bare period tokens as compact labels for scoped or verbose short labels", () => {
    const mixed = report({
      sourceId: "mixed",
      sourceLabel: "Mixed",
      windows: [
        { id: "a", label: "Session", shortLabel: "5h", summary: true, usedPct: 10 },
        { id: "b", label: "Weekly · Opus", shortLabel: "wk Opus", summary: true, usedPct: 20 },
        {
          id: "c",
          label: "Code review · Weekly",
          shortLabel: "Code review wk",
          summary: true,
          usedPct: 30,
        },
        {
          id: "d",
          label: "Gemini Models · Weekly",
          shortLabel: "Gemini Models weekly",
          summary: true,
          usedPct: 40,
        },
        {
          id: "e",
          label: "Gemini Models · 5h",
          shortLabel: "Gemini Models 5h",
          summary: true,
          usedPct: 50,
        },
        { id: "f", label: "Monthly", shortLabel: "Monthly", summary: true, usedPct: 60 },
        { id: "g", label: "Premium requests", summary: true, usedPct: 70 },
      ],
    });
    const items = windows([mixed], preferences(null));

    expect(items.map((item) => [item.shortLabel, item.compactLabel])).toEqual([
      ["5h", "5h"],
      ["wk Opus", "wk"],
      ["Code review wk", "wk"],
      ["Gemini Models weekly", "wk"],
      ["Gemini Models 5h", "5h"],
      ["Monthly", "mo"],
      ["Premium requests", ""],
    ]);
  });

  it("formats the share left when the user reads usage as remaining", () => {
    const items = windows(
      [claude, codex],
      preferences(
        [
          { sourceId: "claude", windowId: "five-hour" },
          { sourceId: "codex", windowId: "weekly" },
        ],
        "remaining",
      ),
    );

    expect(items.map((item) => item.percentText)).toEqual(["69%", "88%"]);
    expect(items.map((item) => item.label)).toEqual([
      "Claude Session 69% left",
      "Codex Weekly 88% left",
    ]);
  });

  it("leaves out a pinned window that no report has, or that reports no percent", () => {
    const noPercent = report({
      sourceId: "opencode",
      sourceLabel: "OpenCode",
      windows: [{ id: "monthly", label: "Monthly" }],
    });
    const items = windows(
      [claude, noPercent],
      preferences([
        { sourceId: "claude", windowId: "monthly" },
        { sourceId: "codex", windowId: "weekly" },
        { sourceId: "opencode", windowId: "monthly" },
      ]),
    );

    expect(items).toEqual([]);
  });

  it("shows a pin once per account of the source", () => {
    const personal = report({
      sourceId: "claude",
      sourceLabel: "Claude",
      account: "personal",
      windows: [{ id: "five-hour", label: "5-hour", usedPct: 10 }],
    });
    const work = report({
      sourceId: "claude",
      sourceLabel: "Claude",
      account: "work",
      windows: [{ id: "five-hour", label: "5-hour", usedPct: 90 }],
    });
    const items = windows(
      [personal, codex, work],
      preferences([{ sourceId: "claude", windowId: "five-hour" }]),
    );

    expect(items.map((item) => [item.label, item.percentText])).toEqual([
      ["Claude (personal) 5-hour 10% used", "10%"],
      ["Claude (work) 5-hour 90% used", "90%"],
    ]);
  });
});

it("shows retained windows and marks errored sources in the sidebar summary", () => {
  if (claude.report.status !== "available" || codex.report.status !== "available")
    throw new Error("fixtures must be available");
  const expired: UsageReportEntry = {
    ...claude,
    lastSuccessful: { fetchedAt: claude.fetchedAt, report: claude.report },
    report: {
      status: "unavailable",
      problem: { kind: "expired", expiresAt: "2026-10-01T00:00:00.000Z", refreshedBy: "claude" },
    },
  };
  const failed: UsageReportEntry = {
    ...codex,
    lastSuccessful: { fetchedAt: codex.fetchedAt, report: codex.report },
    report: { status: "error", error: "Store deleted" },
  };
  const expected = [
    { key: "claude:default", hasError: false, windows: ["31%"] },
    { key: "codex:default", hasError: true, windows: ["12%"] },
  ];
  const summarize = (pins: UsagePreferences["pins"]) =>
    resolvePinnedUsage([expired, failed], preferences(pins)).map((source) => ({
      key: source.key,
      hasError: source.hasError,
      windows: source.windows.map((window) => window.percentText),
    }));

  expect(summarize(null)).toEqual(expected);
  expect(
    summarize([
      { sourceId: "claude", windowId: "five-hour" },
      { sourceId: "codex", windowId: "weekly" },
    ]),
  ).toEqual(expected);
  expect(
    resolvePinnedUsage(
      [{ ...failed, lastSuccessful: undefined }],
      preferences([{ sourceId: "codex", windowId: "weekly" }]),
    ),
  ).toEqual([]);

  const deferred: UsageReportEntry = {
    ...claude,
    refreshDeferred: {
      reason: "Rate limited by Claude.",
      retryAt: "2026-01-01T00:10:00.000Z",
    },
  };
  expect(
    resolvePinnedUsage([deferred], preferences([{ sourceId: "claude", windowId: "five-hour" }])),
  ).toMatchObject([{ key: "claude:default", hasError: false, windows: [{ percentText: "31%" }] }]);
});

it("localizes pinned labels and meanings while preserving custom window names", async () => {
  const { i18n } = await import("@/i18n/i18next");
  await i18n.changeLanguage("ja");
  try {
    const entries = [
      report({
        sourceId: "test",
        sourceLabel: "Test",
        windows: [
          { id: "session", label: "Session", summary: true, usedPct: 70 },
          { id: "weekly", label: "My allowance", summary: true, usedPct: 20 },
        ],
      }),
    ];
    expect(windows(entries, preferences(null)).map((w) => [w.label, w.shortLabel])).toEqual([
      ["Test セッション 70% 使用済み", "セッション"],
      ["Test My allowance 20% 使用済み", "My allowance"],
    ]);
    expect(windows(entries, preferences(null, "remaining"))[0].label).toBe(
      "Test セッション 残り 30%",
    );
  } finally {
    await i18n.changeLanguage("en");
  }
});
