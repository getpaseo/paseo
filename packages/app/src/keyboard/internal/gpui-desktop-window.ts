import { useMemo } from "react";
import type { KeyActivationSuppression, TabNavigationSuppression } from "./sources/hardware.gpui";

export interface GpuiSavedFocus {
  readonly hasTarget: boolean;
  restore(): Promise<boolean>;
  discard(): void;
}

export interface GpuiDesktopWindowHandle {
  suppressTabNavigation(options: TabNavigationSuppression): { remove(): void };
  suppressKeyActivation(options: KeyActivationSuppression): { remove(): void };
  setFocusRingColor(color: string | null): Promise<void>;
  saveFocus(options?: { takeModalRestore?: boolean }): GpuiSavedFocus;
}

interface GpuiDesktopModule {
  DesktopWindow: new (id: number) => GpuiDesktopWindowHandle;
  useDesktopWindowId: () => number;
}

function loadGpuiDesktopModule(): GpuiDesktopModule | null {
  try {
    // Only the GPUI Metro build installs `@react-native-gpui/core`.
    const desktop = require("@react-native-gpui/core/desktop") as Partial<GpuiDesktopModule>;
    if (
      typeof desktop?.DesktopWindow === "function" &&
      typeof desktop?.useDesktopWindowId === "function"
    ) {
      return desktop as GpuiDesktopModule;
    }
    return null;
  } catch {
    return null;
  }
}

const gpuiDesktop = loadGpuiDesktopModule();

export function hasGpuiDesktopWindow(): boolean {
  return gpuiDesktop !== null;
}

/**
 * Returns a memoized `DesktopWindow` handle for the current GPUI window, or `null` when
 * running outside the GPUI runtime (for example in unit or browser tests).
 */
export function useGpuiDesktopWindow(): GpuiDesktopWindowHandle | null {
  const windowId = gpuiDesktop ? gpuiDesktop.useDesktopWindowId() : 0;
  return useMemo(() => (gpuiDesktop ? new gpuiDesktop.DesktopWindow(windowId) : null), [windowId]);
}
