import { describe, expect, test } from "vitest";
import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import { compareTargetReports, type TargetUsageReport } from "./index.js";

function baselineCanonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested) =>
    nested !== null && typeof nested === "object" && !Array.isArray(nested)
      ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => a.localeCompare(b)))
      : nested,
  );
}

function baselineCompareTargetReports(a: TargetUsageReport, b: TargetUsageReport): number {
  const rank = (report: TargetUsageReport): number => {
    if (report.status === "pending") return 0;
    switch (report.entry.report.status) {
      case "available":
        return report.stale ? 4 : 5;
      case "error":
        return report.entry.lastSuccessful ? 3 : 1;
      case "unavailable":
        return 2;
      case "not_fetched":
        return 1;
    }
  };
  const difference = rank(a) - rank(b);
  if (difference) return difference;
  const timeA = a.status === "ready" ? (a.entry.successfulAt ?? a.entry.fetchedAt) : "";
  const timeB = b.status === "ready" ? (b.entry.successfulAt ?? b.entry.fetchedAt) : "";
  return (
    timeA.localeCompare(timeB) || baselineCanonicalJson(a).localeCompare(baselineCanonicalJson(b))
  );
}

function makeReadyReport(
  overrides: Partial<UsageReportEntry> & {
    id: string;
    report: UsageReportEntry["report"];
  },
  stale = false,
): Extract<TargetUsageReport, { status: "ready" }> {
  return {
    id: overrides.id,
    status: "ready",
    stale,
    entry: {
      account: { label: "user@example.com" },
      fetchedAt: "2026-04-01T12:00:00.000Z",
      sourceId: "claude",
      sourceLabel: "Claude",
      ...overrides,
    },
  };
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("compareTargetReports", () => {
  test("orders distinct status ranks from pending to fresh available", () => {
    const pending: TargetUsageReport = {
      id: "r0",
      status: "pending",
      sourceId: "claude",
      sourceLabel: "Claude",
      account: "a@example.com",
    };
    const errorNoLast = makeReadyReport({
      id: "r1a",
      report: { status: "error", error: "network" },
    });
    const notFetched = makeReadyReport({
      id: "r1b",
      report: { status: "not_fetched" },
    });
    const unavailable = makeReadyReport({
      id: "r2",
      report: { status: "unavailable", problem: { kind: "no_quota", detail: "none" } },
    });
    const errorWithLast = makeReadyReport({
      id: "r3",
      report: { status: "error", error: "timeout" },
      lastSuccessful: {
        fetchedAt: "2026-04-01T11:00:00.000Z",
        report: { status: "available", windows: [] },
      },
    });
    const staleAvailable = makeReadyReport(
      {
        id: "r4",
        report: { status: "available", windows: [] },
      },
      true,
    );
    const freshAvailable = makeReadyReport(
      {
        id: "r5",
        report: { status: "available", windows: [] },
      },
      false,
    );

    const shuffled = [
      freshAvailable,
      unavailable,
      pending,
      staleAvailable,
      errorWithLast,
      errorNoLast,
      notFetched,
    ];
    const sorted = shuffled.slice().sort(compareTargetReports);
    const baselineSorted = shuffled.slice().sort(baselineCompareTargetReports);

    expect(sorted).toEqual(baselineSorted);
    expect(sorted.map((r) => r.id)).toEqual(["r0", "r1a", "r1b", "r2", "r3", "r4", "r5"]);
  });

  test("breaks rank ties by successfulAt ?? fetchedAt timestamp", () => {
    const olderFetched = makeReadyReport({
      id: "a",
      fetchedAt: "2026-04-01T10:00:00.000Z",
      report: { status: "available", windows: [] },
    });
    const newerFetchedOlderSuccessful = makeReadyReport({
      id: "b",
      fetchedAt: "2026-04-01T14:00:00.000Z",
      successfulAt: "2026-04-01T09:00:00.000Z",
      report: { status: "available", windows: [] },
    });
    const newerSuccessful = makeReadyReport({
      id: "c",
      fetchedAt: "2026-04-01T11:00:00.000Z",
      successfulAt: "2026-04-01T15:00:00.000Z",
      report: { status: "available", windows: [] },
    });

    const reports = [newerSuccessful, olderFetched, newerFetchedOlderSuccessful];
    expect(
      reports
        .slice()
        .sort(compareTargetReports)
        .map((r) => r.id),
    ).toEqual(["b", "a", "c"]);
    expect(reports.slice().sort(compareTargetReports)).toEqual(
      reports.slice().sort(baselineCompareTargetReports),
    );
  });

  test("breaks rank and timestamp ties via canonicalJson regardless of nested key order", () => {
    const reportA: TargetUsageReport = {
      status: "ready",
      stale: false,
      id: "same-id",
      entry: {
        sourceLabel: "Claude",
        sourceId: "claude",
        fetchedAt: "2026-04-01T12:00:00.000Z",
        account: { label: "acct" },
        id: "same-id",
        report: {
          windows: [{ usedPct: 42, id: "five_hour", label: "5h" }],
          planLabel: "Pro",
          status: "available",
        },
      },
    };
    // Exact same content as reportA, but object keys inserted in completely different orders.
    const reportASameContentReorderedKeys: TargetUsageReport = {
      id: "same-id",
      stale: false,
      status: "ready",
      entry: {
        account: { label: "acct" },
        fetchedAt: "2026-04-01T12:00:00.000Z",
        id: "same-id",
        report: {
          planLabel: "Pro",
          status: "available",
          windows: [{ id: "five_hour", label: "5h", usedPct: 42 }],
        },
        sourceId: "claude",
        sourceLabel: "Claude",
      },
    };
    const reportB: TargetUsageReport = {
      id: "same-id",
      status: "ready",
      stale: false,
      entry: {
        account: { label: "acct" },
        fetchedAt: "2026-04-01T12:00:00.000Z",
        id: "same-id",
        report: {
          status: "available",
          planLabel: "Team",
          windows: [{ id: "five_hour", label: "5h", usedPct: 42 }],
        },
        sourceId: "claude",
        sourceLabel: "Claude",
      },
    };

    expect(compareTargetReports(reportA, reportA)).toBe(0);
    expect(compareTargetReports(reportA, reportASameContentReorderedKeys)).toBe(0);
    expect(compareTargetReports(reportASameContentReorderedKeys, reportA)).toBe(0);
    expect(Math.sign(compareTargetReports(reportA, reportB))).toBe(
      Math.sign(baselineCompareTargetReports(reportA, reportB)),
    );
    expect(Math.sign(compareTargetReports(reportB, reportA))).toBe(
      -Math.sign(compareTargetReports(reportA, reportB)),
    );
  });

  test("matches baseline comparator exactly across randomized tied and untied reports", () => {
    const rand = createMulberry32(4242);
    const timestamps = [
      "2026-04-01T12:00:00.000Z",
      "2026-04-01T12:05:00.000Z",
      "2026-04-01T12:10:00.000Z",
    ];
    const reports: TargetUsageReport[] = [];

    for (let i = 0; i < 400; i += 1) {
      const kind = Math.floor(rand() * 7);
      const id = `source:account-${i % 40}`;
      const ts = timestamps[Math.floor(rand() * timestamps.length)]!;
      if (kind === 0) {
        reports.push({
          status: "pending",
          sourceLabel: "Claude",
          id,
          sourceId: "claude",
          account: `acct-${i}`,
        });
      } else if (kind === 1) {
        reports.push(
          makeReadyReport({
            id,
            fetchedAt: ts,
            account: { label: `acct-${i}` },
            report: { status: "error", error: `err-${i % 15}` },
          }),
        );
      } else if (kind === 2) {
        reports.push(
          makeReadyReport({
            id,
            fetchedAt: ts,
            account: { label: `acct-${i}` },
            report: { status: "not_fetched" },
          }),
        );
      } else if (kind === 3) {
        reports.push(
          makeReadyReport({
            id,
            fetchedAt: ts,
            account: { label: `acct-${i}` },
            report: {
              status: "unavailable",
              problem: { kind: "no_quota", detail: `detail-${i % 10}` },
            },
          }),
        );
      } else if (kind === 4) {
        reports.push(
          makeReadyReport({
            id,
            fetchedAt: ts,
            successfulAt: rand() < 0.5 ? ts : undefined,
            account: { label: `acct-${i}` },
            report: { status: "error", error: `err-${i % 15}` },
            lastSuccessful: {
              fetchedAt: "2026-04-01T11:00:00.000Z",
              report: {
                status: "available",
                windows: [{ usedPct: i % 100, label: "5h", id: "five_hour" }],
              },
            },
          }),
        );
      } else {
        const stale = kind === 5;
        reports.push(
          makeReadyReport(
            {
              id,
              fetchedAt: ts,
              successfulAt: rand() < 0.5 ? ts : undefined,
              account: { label: `acct-${i}` },
              report: {
                windows: [
                  { usedPct: i % 100, id: "five_hour", label: "5h" },
                  { id: "seven_day", usedPct: (i * 7) % 100, label: "7d" },
                ],
                planLabel: i % 2 === 0 ? "Pro" : "Max",
                status: "available",
              },
            },
            stale,
          ),
        );
      }
    }

    const expected = reports.slice().sort(baselineCompareTargetReports);
    const actual = reports.slice().sort(compareTargetReports);
    expect(actual).toEqual(expected);

    // Second pass exercises WeakMap cache hits and must remain identical.
    const actualCached = reports.slice().sort(compareTargetReports);
    expect(actualCached).toEqual(expected);
  });
});
