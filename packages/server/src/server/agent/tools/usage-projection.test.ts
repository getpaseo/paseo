import { expect, test } from "vitest";
import { projectCompactUsageReport } from "./usage-projection.js";

test("projects usage without UI chrome and retains quota and balances", () => {
  expect(
    projectCompactUsageReport({
      id: "vendor:a",
      status: "ready",
      stale: true,
      entry: {
        id: "vendor:a",
        sourceId: "vendor",
        sourceLabel: "Vendor",
        icon: "icon",
        account: { label: "Account" },
        fetchedAt: "now",
        successfulAt: "now",
        report: {
          status: "available",
          windows: [
            { id: "weekly", label: "Weekly", usedPct: 100, shortLabel: "wk", tone: "danger" },
          ],
          balances: [{ id: "credits", label: "Credits", remaining: 5, unit: "usd", tone: "ok" }],
          details: [],
        },
      },
    }),
  ).toEqual({
    sourceId: "vendor",
    sourceLabel: "Vendor",
    account: "Account",
    status: "available",
    fetchedAt: "now",
    successfulAt: "now",
    stale: true,
    windows: [{ id: "weekly", label: "Weekly", usedPct: 100 }],
    balances: [{ id: "credits", label: "Credits", remaining: 5, unit: "usd" }],
  });
});

test("projects pending, manual and errors with retained readings", () => {
  expect(
    projectCompactUsageReport({ id: "x:a", status: "pending", sourceId: "x", sourceLabel: "X" }),
  ).toEqual({ sourceId: "x", sourceLabel: "X", status: "pending" });
  const base = { id: "x:a", sourceId: "x", sourceLabel: "X", account: {}, fetchedAt: "now" };
  expect(
    projectCompactUsageReport({
      id: "x:a",
      status: "ready",
      stale: false,
      entry: { ...base, refresh: "manual", report: { status: "not_fetched" } },
    }),
  ).toEqual({
    sourceId: "x",
    sourceLabel: "X",
    refresh: "manual",
    status: "not_fetched",
    fetchedAt: "now",
  });
  expect(
    projectCompactUsageReport({
      id: "x:a",
      status: "ready",
      stale: false,
      entry: {
        ...base,
        report: { status: "error", error: "failed" },
        lastSuccessful: { fetchedAt: "before", report: { status: "available", windows: [] } },
      },
    }),
  ).toEqual({
    sourceId: "x",
    sourceLabel: "X",
    status: "error",
    error: "failed",
    fetchedAt: "now",
    lastSuccessfulAt: "before",
    windows: [],
  });
});
