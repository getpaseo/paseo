import { describe, expect, it } from "vitest";
import { providerUsageSummary, reportsForProvider } from "./provider-usage";
import type { UsageReportEntry, UsageWindow } from "./types";

function report(
  input: Partial<UsageReportEntry> & { sourceId: string; windows?: UsageWindow[] },
): UsageReportEntry {
  const { windows = [], ...rest } = input;
  return {
    id: `${input.sourceId}:${input.account?.label ?? "default"}`,
    sourceLabel: input.sourceId,
    account: {},
    fetchedAt: "2026-01-01T00:00:00.000Z",
    report: { status: "available", windows },
    ...rest,
  };
}

const session: UsageWindow = { id: "five_hour", label: "Session", shortLabel: "5h", usedPct: 4 };
const weekly: UsageWindow = { id: "weekly", label: "Weekly", shortLabel: "wk", usedPct: 83 };

describe("reportsForProvider", () => {
  const host = report({ sourceId: "claude", providers: ["claude", "pi"] });
  const team = report({
    sourceId: "claude",
    account: { label: "team" },
    providers: ["claude-team"],
  });
  const codex = report({ sourceId: "codex", providers: ["codex", "opencode"] });

  it("matches the accounts the host attributes to the provider", () => {
    const reports = [host, team, codex];
    expect(reportsForProvider(reports, "claude")).toEqual([host]);
    expect(reportsForProvider(reports, "claude-team")).toEqual([team]);
    expect(reportsForProvider(reports, "opencode")).toEqual([codex]);
    expect(reportsForProvider(reports, "antigravity")).toEqual([]);
  });

  it("falls back to the source ID on hosts that do not attribute reports", () => {
    const legacy = report({ sourceId: "claude" });
    expect(reportsForProvider([legacy], "claude")).toEqual([legacy]);
    expect(reportsForProvider([legacy], "claude-team")).toEqual([]);
  });
});

describe("providerUsageSummary", () => {
  it("names each summary window with its short label", () => {
    const entry = report({
      sourceId: "claude",
      windows: [
        { ...session, summary: true },
        { ...weekly, summary: true },
        { id: "opus", label: "Opus", usedPct: 10 },
      ],
    });
    expect(providerUsageSummary([entry], "used", "en")).toBe("5h 4% · wk 83%");
  });

  it("shows every window when the source marks none for the summary", () => {
    const entry = report({ sourceId: "codex", windows: [session, weekly] });
    expect(providerUsageSummary([entry], "remaining", "en")).toBe("5h 96% · wk 17%");
  });

  it("is empty when no account has a reading", () => {
    const failed: UsageReportEntry = {
      ...report({ sourceId: "claude" }),
      report: { status: "unavailable", problem: { kind: "rejected", status: 401 } },
    };
    const unknown = report({
      sourceId: "codex",
      windows: [{ id: "weekly", label: "Weekly", usedPct: null }],
    });
    expect(providerUsageSummary([failed, unknown], "used", "en")).toBe("");
    expect(providerUsageSummary([], "used", "en")).toBe("");
  });
});
