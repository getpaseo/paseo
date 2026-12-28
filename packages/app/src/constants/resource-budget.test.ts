import { describe, expect, it } from "vitest";
import { resolveResourceBudgets } from "./resource-budget-tables";
import * as gpuiBudget from "./resource-budget.gpui";

describe("resource budget per target", () => {
  it("resolves mobile and desktop resource budget limits for iOS, Android, web, and Electron", () => {
    expect(resolveResourceBudgets({ isNative: true })).toEqual({
      workspaceDeckRetentionLimit: 1,
      mountedTabsPerPane: 3,
      hiddenTimelineRetentionLimit: 6,
      sourceFileBudgets: { highlighted: 1024 * 1024, plain: 10 * 1024 * 1024 },
    });
    expect(resolveResourceBudgets({ isNative: false })).toEqual({
      workspaceDeckRetentionLimit: 10,
      mountedTabsPerPane: 3,
      hiddenTimelineRetentionLimit: 8,
      sourceFileBudgets: { highlighted: 10 * 1024 * 1024, plain: 50 * 1024 * 1024 },
    });
  });

  it("caps retained workspaces at 3 on GPUI while keeping desktop source-file budgets", () => {
    expect({
      workspaceDeckRetentionLimit: gpuiBudget.workspaceDeckRetentionLimit,
      mountedTabsPerPane: gpuiBudget.mountedTabsPerPane,
      hiddenTimelineRetentionLimit: gpuiBudget.hiddenTimelineRetentionLimit,
      sourceFileBudgets: gpuiBudget.sourceFileBudgets,
    }).toEqual({
      workspaceDeckRetentionLimit: 3,
      mountedTabsPerPane: 3,
      hiddenTimelineRetentionLimit: 6,
      sourceFileBudgets: { highlighted: 10 * 1024 * 1024, plain: 50 * 1024 * 1024 },
    });
    expect("resolveResourceBudgets" in gpuiBudget).toBe(false);
  });
});
