import { describe, expect, it } from "vitest";
import type { SidebarStateBucket } from "@/hooks/sidebar-workspaces-view-model";
import {
  prioritizeRunningWorkspaces,
  runningWorkspaceStartTime,
  type RunningWorkspaceOrderMeta,
} from "./sidebar-running-order";

interface Row extends RunningWorkspaceOrderMeta {
  id: string;
}

function row(
  id: string,
  overrides: Partial<RunningWorkspaceOrderMeta> & { statusBucket?: SidebarStateBucket } = {},
): Row {
  return {
    id,
    statusBucket: overrides.statusBucket ?? "done",
    statusEnteredAt: overrides.statusEnteredAt ?? null,
    lastUserMessageAt: overrides.lastUserMessageAt ?? null,
    createdAt: overrides.createdAt ?? null,
  };
}

function d(iso: string): Date {
  return new Date(iso);
}

describe("runningWorkspaceStartTime", () => {
  it("prefers statusEnteredAt, falling back to lastUserMessageAt then createdAt", () => {
    const entered = d("2026-12-14T10:30:00Z");
    const prompted = d("2026-12-14T10:15:00Z");
    const created = d("2026-12-14T09:00:00Z");

    expect(
      runningWorkspaceStartTime(
        row("a", { statusEnteredAt: entered, lastUserMessageAt: prompted, createdAt: created }),
      ),
    ).toBe(entered.getTime());
    expect(
      runningWorkspaceStartTime(
        row("b", { statusEnteredAt: null, lastUserMessageAt: prompted, createdAt: created }),
      ),
    ).toBe(prompted.getTime());
    expect(
      runningWorkspaceStartTime(
        row("c", { statusEnteredAt: null, lastUserMessageAt: null, createdAt: created }),
      ),
    ).toBe(created.getTime());
    expect(runningWorkspaceStartTime(row("d"))).toBeNull();
  });
});

describe("prioritizeRunningWorkspaces", () => {
  it("floats a running workspace from the tail of a long list to the top", () => {
    const items = [
      row("ws-1", { createdAt: d("2026-12-14T12:00:00Z") }),
      row("ws-2", { createdAt: d("2026-12-14T11:00:00Z") }),
      row("ws-3", { createdAt: d("2026-12-14T10:00:00Z") }),
      row("ws-old-running", {
        statusBucket: "running",
        statusEnteredAt: d("2026-12-14T12:05:00Z"),
        createdAt: d("2026-12-10T08:00:00Z"),
      }),
    ];

    const ordered = prioritizeRunningWorkspaces(items, (item) => item);

    expect(ordered.map((item) => item.id)).toEqual(["ws-old-running", "ws-1", "ws-2", "ws-3"]);
  });

  it("orders multiple running workspaces by most recently started first", () => {
    const items = [
      row("idle-newest", { createdAt: d("2026-12-14T12:00:00Z") }),
      row("running-1h-ago", {
        statusBucket: "running",
        statusEnteredAt: d("2026-12-14T11:00:00Z"),
        createdAt: d("2026-12-14T10:50:00Z"),
      }),
      row("attention-row", {
        statusBucket: "attention",
        statusEnteredAt: d("2026-12-14T11:55:00Z"),
      }),
      row("running-30m-ago", {
        statusBucket: "running",
        statusEnteredAt: d("2026-12-14T11:30:00Z"),
        createdAt: d("2026-12-01T08:00:00Z"),
      }),
      row("running-5m-ago", {
        statusBucket: "running",
        statusEnteredAt: d("2026-12-14T11:55:00Z"),
        createdAt: d("2026-11-01T08:00:00Z"),
      }),
    ];

    const ordered = prioritizeRunningWorkspaces(items, (item) => item);

    expect(ordered.map((item) => item.id)).toEqual([
      "running-5m-ago",
      "running-30m-ago",
      "running-1h-ago",
      "idle-newest",
      "attention-row",
    ]);
  });

  it("places running rows with a start time ahead of running rows without one and preserves ties", () => {
    const sameTime = d("2026-12-14T11:30:00Z");
    const items = [
      row("running-null-1", { statusBucket: "running" }),
      row("running-tie-a", { statusBucket: "running", statusEnteredAt: sameTime }),
      row("running-tie-b", { statusBucket: "running", statusEnteredAt: sameTime }),
      row("running-null-2", { statusBucket: "running" }),
      row("done-row"),
    ];

    const ordered = prioritizeRunningWorkspaces(items, (item) => item);

    expect(ordered.map((item) => item.id)).toEqual([
      "running-tie-a",
      "running-tie-b",
      "running-null-1",
      "running-null-2",
      "done-row",
    ]);
  });

  it("keeps non-running statuses in their existing relative order", () => {
    const items = [
      row("done-1", { statusBucket: "done" }),
      row("needs-input", { statusBucket: "needs_input" }),
      row("failed", { statusBucket: "failed" }),
      row("waiting", { statusBucket: "waiting" }),
      row("attention", { statusBucket: "attention" }),
    ];

    const ordered = prioritizeRunningWorkspaces(items, (item) => item);

    expect(ordered).toBe(items);
  });

  it("returns the same reference when running workspaces are already ordered at the top", () => {
    const items = [
      row("running-newer", {
        statusBucket: "running",
        statusEnteredAt: d("2026-12-14T11:30:00Z"),
      }),
      row("running-older", {
        statusBucket: "running",
        statusEnteredAt: d("2026-12-14T11:00:00Z"),
      }),
      row("done-1"),
    ];

    const ordered = prioritizeRunningWorkspaces(items, (item) => item);

    expect(ordered).toBe(items);
  });

  it("returns the same reference for empty or single-item lists and does not mutate input", () => {
    const single = [row("only", { statusBucket: "running" })];
    expect(prioritizeRunningWorkspaces(single, (item) => item)).toBe(single);

    const input = [
      row("done-1"),
      row("running-1", { statusBucket: "running", statusEnteredAt: d("2026-12-14T11:30:00Z") }),
    ];
    const snapshot = [...input];
    const ordered = prioritizeRunningWorkspaces(input, (item) => item);
    expect(ordered.map((item) => item.id)).toEqual(["running-1", "done-1"]);
    expect(input).toEqual(snapshot);
  });
});
