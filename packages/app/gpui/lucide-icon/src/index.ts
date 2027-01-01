import { StyleSheet } from "react-native";
import { useLucideContext } from "lucide-react-native/context";
import PaseoLucideIconView from "./PaseoLucideIconViewNativeComponent";
import { createLucideIconFactory } from "./create-icon";

export { PaseoLucideIconView };
export type { NativeProps as PaseoLucideIconViewProps } from "./PaseoLucideIconViewNativeComponent";
export { createLucideIconFactory } from "./create-icon";

export const createGpuiLucideIcon = createLucideIconFactory({
  NativeIconView: PaseoLucideIconView,
  useLucideContext,
  flattenStyle: (style) => StyleSheet.flatten(style) as Record<string, unknown> | undefined,
});
