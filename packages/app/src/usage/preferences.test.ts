import { describe, expect, it } from "vitest";
import {
  DEFAULT_USAGE_PREFERENCES,
  isUsagePinned,
  setUsageDisplayAs,
  setUsageHost,
  toggleUsagePin,
  UsagePreferencesSchema,
} from "./preferences";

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
