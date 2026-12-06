import { describe, expect, it } from "vitest";
import { resolveEffectiveSidebarView } from "./selection";

describe("resolveEffectiveSidebarView", () => {
  it("uses the host default when no local selection is stored and the view is installed", () => {
    expect(
      resolveEffectiveSidebarView({
        stored: null,
        hostDefault: "accounts/accounts",
        availableViewIds: ["accounts/accounts", "other/view"],
      }),
    ).toBe("accounts/accounts");
  });

  it("falls back to default when the host default view is not installed", () => {
    expect(
      resolveEffectiveSidebarView({
        stored: null,
        hostDefault: "missing/view",
        availableViewIds: ["accounts/accounts"],
      }),
    ).toBe("default");
  });

  it("lets an explicit stored default override a host default", () => {
    expect(
      resolveEffectiveSidebarView({
        stored: "default",
        hostDefault: "accounts/accounts",
        availableViewIds: ["accounts/accounts"],
      }),
    ).toBe("default");
  });

  it("lets an explicit stored plugin view override a host default", () => {
    expect(
      resolveEffectiveSidebarView({
        stored: "other/view",
        hostDefault: "accounts/accounts",
        availableViewIds: ["accounts/accounts", "other/view"],
      }),
    ).toBe("other/view");
  });

  it("returns default when neither stored nor host default is set", () => {
    expect(
      resolveEffectiveSidebarView({
        stored: null,
        hostDefault: null,
        availableViewIds: ["accounts/accounts"],
      }),
    ).toBe("default");
  });
});
