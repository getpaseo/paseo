import { describe, expect, it } from "vitest";
import { resolveResourceBudgets } from "./resource-budget-tables";
import * as gpuiBudget from "./resource-budget.gpui";

describe("resource budget per target", () => {
  it("resolves mobile and desktop resource budget limits for iOS, Android, web, and Electron", () => {
    expect(resolveResourceBudgets({ isNative: true })).toEqual({
      workspaceDeckRetentionLimit: 1,
      sourceFileBudgets: { highlighted: 1024 * 1024, plain: 10 * 1024 * 1024 },
    });
    expect(resolveResourceBudgets({ isNative: false })).toEqual({
      workspaceDeckRetentionLimit: 10,
      sourceFileBudgets: { highlighted: 10 * 1024 * 1024, plain: 50 * 1024 * 1024 },
    });
  });

  it("exports plain desktop-sized resource budget values on GPUI without a target resolver", () => {
    expect({
      workspaceDeckRetentionLimit: gpuiBudget.workspaceDeckRetentionLimit,
      sourceFileBudgets: gpuiBudget.sourceFileBudgets,
    }).toEqual({
      workspaceDeckRetentionLimit: 10,
      sourceFileBudgets: { highlighted: 10 * 1024 * 1024, plain: 50 * 1024 * 1024 },
    });
    expect("resolveResourceBudgets" in gpuiBudget).toBe(false);
  });
});
