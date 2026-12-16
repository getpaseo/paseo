import { describe, expect, it, vi } from "vitest";

import { resolveNativeTerminalFontFamily } from "./font.native";

vi.mock("react-native", () => ({
  Platform: {
    OS: "android",
    select: <T>(options: { android: T }) => options.android,
  },
}));

describe("Android terminal font selection", () => {
  it("uses the bundled JetBrains Mono for the default stack", () => {
    expect(resolveNativeTerminalFontFamily(undefined)).toBe("JetBrains Mono");
  });

  it("keeps JetBrains Mono ahead of system fallbacks when selected explicitly", () => {
    expect(resolveNativeTerminalFontFamily('"JetBrains Mono", monospace')).toBe("JetBrains Mono");
  });

  it("preserves the alternative system monospace family", () => {
    expect(resolveNativeTerminalFontFamily("sans-serif-monospace")).toBe("sans-serif-monospace");
  });
});
