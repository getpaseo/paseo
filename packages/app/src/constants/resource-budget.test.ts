import { describe, expect, it } from "vitest";
import { resolveResourceBudgets } from "./resource-budget-tables";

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
});
