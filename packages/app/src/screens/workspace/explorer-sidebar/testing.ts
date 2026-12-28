import type { ShellIntent } from "@/shell-layout/types";

/** The shell an Explorer test runs under: a workspace with the Explorer wanted open beside it. */
export function makeShellIntent(overrides: Partial<ShellIntent> = {}): ShellIntent {
  return {
    chromeEnabled: true,
    focusMode: false,
    leadingWantedDocked: false,
    leadingPreferredWidth: 320,
    trailingWantedOpen: true,
    trailingPreferredWidth: 320,
    trailingMinWidth: 240,
    centerMinWidth: 0,
    activeOverlay: "none",
    floatingHeaderEligible: false,
    hasTopLeftWindowControls: false,
    leadingUsageItemShown: false,
    consumesWideTopInset: true,
    ...overrides,
  };
}
