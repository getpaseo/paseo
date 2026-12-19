import { describe, expect, it } from "vitest";
import { displayPercent, resolveUsageSnapshot } from "./model";
import {
  arrangeUsageReports,
  DEFAULT_USAGE_PREFERENCES,
  effectiveUsagePins,
  isUsagePinned,
  setUsageDisplayAs,
  setUsageHost,
  toggleUsagePin,
  UsagePreferencesSchema,
  type UsagePin,
  type UsagePreferences,
} from "./preferences";
import type { UsageReportEntry } from "./types";

const claudeFiveHour = { sourceId: "claude", windowId: "five-hour" };
const codexWeekly = { sourceId: "codex", windowId: "weekly" };

describe("usage preferences", () => {
  it("pins windows in the order the user pins them", () => {
    const pinned = toggleUsagePin({
      preferences: toggleUsagePin({
        preferences: DEFAULT_USAGE_PREFERENCES,
        pin: codexWeekly,
        reports: [],
      }),
      pin: claudeFiveHour,
      reports: [],
    });

    expect(pinned.pins).toEqual([codexWeekly, claudeFiveHour]);
    expect(isUsagePinned(pinned, { sourceId: "codex", windowId: "weekly" }, [])).toBe(true);
    expect(isUsagePinned(pinned, { sourceId: "codex", windowId: "five-hour" }, [])).toBe(false);
  });

  it("unpins a pinned window and keeps the others in order", () => {
    const three = [codexWeekly, claudeFiveHour, { sourceId: "claude", windowId: "weekly" }];
    const unpinned = toggleUsagePin({
      preferences: { ...DEFAULT_USAGE_PREFERENCES, pins: three },
      pin: claudeFiveHour,
      reports: [],
    });

    expect(unpinned.pins).toEqual([codexWeekly, { sourceId: "claude", windowId: "weekly" }]);
  });

  it("switches between used and remaining without touching pins", () => {
    const preferences = { ...DEFAULT_USAGE_PREFERENCES, pins: [codexWeekly] };

    expect(setUsageDisplayAs(preferences, "remaining")).toEqual({
      ...DEFAULT_USAGE_PREFERENCES,
      displayAs: "remaining",
      pins: [codexWeekly],
    });
  });

  it("remembers the picked host without touching pins", () => {
    expect(setUsageHost({ ...DEFAULT_USAGE_PREFERENCES, pins: [codexWeekly] }, "server")).toEqual({
      ...DEFAULT_USAGE_PREFERENCES,
      pins: [codexWeekly],
      serverId: "server",
    });
  });

  it("reads preferences saved before hosts could be picked as no pick", () => {
    expect(UsagePreferencesSchema.parse({ displayAs: "remaining", pinned: [codexWeekly] })).toEqual(
      { ...DEFAULT_USAGE_PREFERENCES, displayAs: "remaining", pins: [codexWeekly] },
    );
  });
});

it("default sidebar windows are pinned on cards and the first toggle removes only that row", () => {
  const reports = [
    {
      id: "claude:default",
      sourceId: "claude",
      sourceLabel: "Claude",
      account: {},
      fetchedAt: "2026-10-02T00:00:00Z",
      report: {
        status: "available" as const,
        windows: [
          { id: "five_hour", label: "5-hour", summary: true, usedPct: 31 },
          { id: "weekly", label: "Weekly", summary: true, usedPct: 54 },
        ],
      },
    },
    {
      id: "codex:default",
      sourceId: "codex",
      sourceLabel: "Codex",
      account: {},
      fetchedAt: "2026-10-02T00:00:00Z",
      report: {
        status: "available" as const,
        windows: [{ id: "five_hour", label: "5-hour", summary: true, usedPct: 7 }],
      },
    },
  ];
  const pins = [
    { sourceId: "claude", windowId: "five_hour" },
    { sourceId: "claude", windowId: "weekly" },
    { sourceId: "codex", windowId: "five_hour" },
  ];
  for (const pin of pins) expect(isUsagePinned(DEFAULT_USAGE_PREFERENCES, pin, reports)).toBe(true);
  const changed = toggleUsagePin({
    preferences: DEFAULT_USAGE_PREFERENCES,
    pin: pins[1]!,
    reports,
  });
  expect(isUsagePinned(changed, pins[1]!, reports)).toBe(false);
  expect(isUsagePinned(changed, pins[0]!, reports)).toBe(true);
  expect(isUsagePinned(changed, pins[2]!, reports)).toBe(true);
  const empty = toggleUsagePin({
    preferences: toggleUsagePin({ preferences: changed, pin: pins[0]!, reports }),
    pin: pins[2]!,
    reports,
  });
  const restored = UsagePreferencesSchema.parse(JSON.parse(JSON.stringify(empty)));
  for (const pin of pins) expect(isUsagePinned(restored, pin, reports)).toBe(false);
});

it("reads old selections without losing display or host and preserves an explicit empty selection", () => {
  for (const [input, pins] of [
    [{ pinned: [] }, null],
    [{ pinned: [codexWeekly] }, [codexWeekly]],
    [{ pins: [], pinned: [codexWeekly] }, []],
    [{ pins: null, pinned: [codexWeekly] }, null],
    [{ pins: "bad", pinned: [codexWeekly] }, null],
  ] as const) {
    expect(
      UsagePreferencesSchema.parse({ displayAs: "remaining", serverId: "host", ...input }),
    ).toEqual({ ...DEFAULT_USAGE_PREFERENCES, displayAs: "remaining", serverId: "host", pins });
  }
});

describe("balance pins", () => {
  const codexCredits = { sourceId: "codex", balanceId: "credits" };
  const reports = [
    {
      id: "codex:default",
      sourceId: "codex",
      sourceLabel: "Codex",
      account: {},
      fetchedAt: "2026-10-02T00:00:00Z",
      report: {
        status: "available" as const,
        windows: [{ id: "weekly", label: "Weekly", summary: true, usedPct: 12 }],
        balances: [
          { id: "credits", label: "Credits", remaining: 420, unit: "credits" as const },
          { id: "weekly", label: "Weekly spend", used: 3, unit: "usd" as const },
        ],
      },
    },
  ];

  it("pins a balance beside the default windows and unpins it again", () => {
    const pinned = toggleUsagePin({
      preferences: DEFAULT_USAGE_PREFERENCES,
      pin: codexCredits,
      reports,
    });

    expect(pinned.pins).toEqual([codexWeekly, codexCredits]);
    expect(isUsagePinned(pinned, codexCredits, reports)).toBe(true);
    expect(isUsagePinned(DEFAULT_USAGE_PREFERENCES, codexCredits, reports)).toBe(false);

    const unpinned = toggleUsagePin({ preferences: pinned, pin: codexCredits, reports });
    expect(unpinned.pins).toEqual([codexWeekly]);
  });

  it("never mistakes a balance pin for a window pin with the same id", () => {
    const preferences = { ...DEFAULT_USAGE_PREFERENCES, pins: [codexWeekly] };

    expect(isUsagePinned(preferences, { sourceId: "codex", balanceId: "weekly" }, reports)).toBe(
      false,
    );
  });

  it("saves and reads balance pins beside saved window pins", () => {
    const saved = { ...DEFAULT_USAGE_PREFERENCES, pins: [codexWeekly, codexCredits] };

    expect(UsagePreferencesSchema.parse(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
  });
});

function makeReport(
  overrides: Partial<UsageReportEntry> & {
    id: string;
    sourceId?: string;
    sourceLabel?: string;
    accountLabel?: string;
  },
): UsageReportEntry {
  const { accountLabel, ...rest } = overrides;
  return {
    sourceId: overrides.sourceId ?? overrides.id.split(":")[0] ?? "source",
    sourceLabel: overrides.sourceLabel ?? "Source",
    account: accountLabel === undefined ? {} : { label: accountLabel },
    fetchedAt: "2026-10-02T00:00:00Z",
    report: {
      status: "available",
      windows: [{ id: "five_hour", label: "5-hour", summary: true, usedPct: 25 }],
    },
    ...rest,
  };
}

function baselineEffectiveUsagePins(
  preferences: UsagePreferences,
  reports: readonly UsageReportEntry[],
): UsagePin[] {
  if (preferences.pins !== null) return preferences.pins;
  const pins = new Map<string, UsagePin>();
  for (const entry of reports) {
    const snapshot = resolveUsageSnapshot(entry);
    if (!snapshot) continue;
    const withPercent = snapshot.report.windows.filter(
      (window) => displayPercent(window, preferences.displayAs) !== null,
    );
    const marked = withPercent.filter((window) => window.summary);
    for (const window of marked.length > 0 ? marked : withPercent.slice(0, 1)) {
      pins.set(JSON.stringify([entry.sourceId, window.id]), {
        sourceId: entry.sourceId,
        windowId: window.id,
      });
    }
  }
  return [...pins.values()];
}

function baselineArrangeUsageReports(
  reports: readonly UsageReportEntry[],
  preferences: UsagePreferences,
): UsageReportEntry[] {
  const rank = new Map(preferences.cardOrder.map((id, index) => [id, index]));
  return [...reports].sort((a, b) => {
    const rankA = rank.get(a.id);
    const rankB = rank.get(b.id);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return (
      a.sourceLabel.localeCompare(b.sourceLabel) ||
      (a.account.label ?? "").localeCompare(b.account.label ?? "") ||
      a.id.localeCompare(b.id)
    );
  });
}

describe("effectiveUsagePins", () => {
  it("keeps special characters in sourceId and windowId collision-free", () => {
    const reports: UsageReportEntry[] = [
      makeReport({
        id: "r1",
        sourceId: "a:b",
        report: {
          status: "available",
          windows: [{ id: "c", label: "C", summary: true, usedPct: 10 }],
        },
      }),
      makeReport({
        id: "r2",
        sourceId: "a",
        report: {
          status: "available",
          windows: [{ id: "b:c", label: "BC", summary: true, usedPct: 20 }],
        },
      }),
      makeReport({
        id: "r3",
        sourceId: 'a","b',
        report: {
          status: "available",
          windows: [{ id: "c", label: "C", summary: true, usedPct: 30 }],
        },
      }),
      makeReport({
        id: "r4",
        sourceId: "a",
        report: {
          status: "available",
          windows: [{ id: 'b","c', label: "BC", summary: true, usedPct: 40 }],
        },
      }),
      makeReport({
        id: "r5",
        sourceId: "a\0b",
        report: {
          status: "available",
          windows: [{ id: "c", label: "C", summary: true, usedPct: 50 }],
        },
      }),
      makeReport({
        id: "r6",
        sourceId: "a",
        report: {
          status: "available",
          windows: [{ id: "b\0c", label: "BC", summary: true, usedPct: 60 }],
        },
      }),
      makeReport({
        id: "r7",
        sourceId: "",
        report: {
          status: "available",
          windows: [{ id: "", label: "Empty", summary: true, usedPct: 70 }],
        },
      }),
    ];

    const actual = effectiveUsagePins(DEFAULT_USAGE_PREFERENCES, reports);
    expect(actual).toEqual(baselineEffectiveUsagePins(DEFAULT_USAGE_PREFERENCES, reports));
    expect(actual).toHaveLength(7);
  });

  it("preserves encounter order across interleaved sources and deduplicates repeated pairs", () => {
    const reports: UsageReportEntry[] = [
      makeReport({
        id: "claude:1",
        sourceId: "claude",
        report: {
          status: "available",
          windows: [{ id: "five_hour", label: "5h", summary: true, usedPct: 10 }],
        },
      }),
      makeReport({
        id: "codex:1",
        sourceId: "codex",
        report: {
          status: "available",
          windows: [{ id: "weekly", label: "7d", summary: true, usedPct: 20 }],
        },
      }),
      makeReport({
        id: "claude:2",
        sourceId: "claude",
        report: {
          status: "available",
          windows: [
            { id: "five_hour", label: "5h", summary: true, usedPct: 30 },
            { id: "weekly", label: "7d", summary: true, usedPct: 40 },
          ],
        },
      }),
      makeReport({
        id: "gemini:1",
        sourceId: "gemini",
        report: {
          status: "available",
          windows: [
            { id: "no_pct", label: "No pct" },
            { id: "first_valid", label: "First", remainingPct: 65 },
            { id: "second_valid", label: "Second", usedPct: 50 },
          ],
        },
      }),
      makeReport({
        id: "unavailable:1",
        sourceId: "unavailable",
        report: { status: "error", error: "offline" },
      }),
    ];

    for (const displayAs of ["used", "remaining"] as const) {
      const prefs = { ...DEFAULT_USAGE_PREFERENCES, displayAs };
      const actual = effectiveUsagePins(prefs, reports);
      expect(actual).toEqual(baselineEffectiveUsagePins(prefs, reports));
      expect(actual).toEqual([
        { sourceId: "claude", windowId: "five_hour" },
        { sourceId: "codex", windowId: "weekly" },
        { sourceId: "claude", windowId: "weekly" },
        { sourceId: "gemini", windowId: "first_valid" },
      ]);
    }
  });
});

describe("arrangeUsageReports", () => {
  it("handles empty and single-element lists without mutating the input", () => {
    const empty: UsageReportEntry[] = [];
    const single = [makeReport({ id: "only", sourceLabel: "Claude" })];

    expect(arrangeUsageReports(empty, DEFAULT_USAGE_PREFERENCES)).toEqual([]);
    expect(arrangeUsageReports(empty, DEFAULT_USAGE_PREFERENCES)).not.toBe(empty);
    expect(arrangeUsageReports(single, DEFAULT_USAGE_PREFERENCES)).toEqual(single);
    expect(arrangeUsageReports(single, DEFAULT_USAGE_PREFERENCES)).not.toBe(single);
  });

  it("breaks ties by sourceLabel, then account label (undefined as empty), then id", () => {
    const reports: UsageReportEntry[] = [
      makeReport({ id: "claude:z", sourceLabel: "Claude", accountLabel: "Work" }),
      makeReport({ id: "claude:a", sourceLabel: "Claude", accountLabel: "Work" }),
      makeReport({ id: "claude:empty-b", sourceLabel: "Claude", accountLabel: "" }),
      makeReport({ id: "claude:undef-a", sourceLabel: "Claude" }),
      makeReport({ id: "claude:personal", sourceLabel: "Claude", accountLabel: "Personal" }),
      makeReport({ id: "codex:1", sourceLabel: "Codex", accountLabel: "Alpha" }),
      makeReport({ id: "anthropic:1", sourceLabel: "Anthropic", accountLabel: "Zed" }),
    ];

    const actual = arrangeUsageReports(reports, DEFAULT_USAGE_PREFERENCES);
    const baseline = baselineArrangeUsageReports(reports, DEFAULT_USAGE_PREFERENCES);
    expect(actual).toEqual(baseline);
    expect(actual.map((r) => r.id)).toEqual([
      "anthropic:1",
      "claude:empty-b",
      "claude:undef-a",
      "claude:personal",
      "claude:a",
      "claude:z",
      "codex:1",
    ]);
  });

  it("matches baseline for partial, full, unknown, and duplicate cardOrder entries", () => {
    const reports: UsageReportEntry[] = [
      makeReport({ id: "r4", sourceLabel: "Codex", accountLabel: "Work" }),
      makeReport({ id: "r2", sourceLabel: "Claude", accountLabel: "Work" }),
      makeReport({ id: "r1", sourceLabel: "Claude", accountLabel: "Personal" }),
      makeReport({ id: "r3", sourceLabel: "Claude", accountLabel: "Work" }),
      makeReport({ id: "r5", sourceLabel: "Gemini" }),
    ];

    const cardOrders = [
      [],
      ["r5", "r3"],
      ["missing", "r4", "r1", "also-missing"],
      ["r2", "r5", "r2"],
      ["r5", "r4", "r3", "r2", "r1"],
    ];

    for (const cardOrder of cardOrders) {
      const prefs: UsagePreferences = { ...DEFAULT_USAGE_PREFERENCES, cardOrder };
      expect(arrangeUsageReports(reports, prefs)).toEqual(
        baselineArrangeUsageReports(reports, prefs),
      );
    }
  });
});
