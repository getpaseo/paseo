import type { ReactNode } from "react";
import { requireNativeViewManager, requireOptionalNativeModule } from "expo-modules-core";
import { NativeViewportProviderView, type GeometryProbeProps } from "./native-viewport-provider";

const hasNativeWindowLayoutModule = requireOptionalNativeModule("PaseoWindowLayout") !== null;
const DefaultGeometryProbe = hasNativeWindowLayoutModule
  ? requireNativeViewManager<GeometryProbeProps>("PaseoWindowLayout")
  : null;

export function ViewportProvider({ children }: { children: ReactNode }) {
  return (
    <NativeViewportProviderView probeComponent={DefaultGeometryProbe}>
      {children}
    </NativeViewportProviderView>
  );
}
