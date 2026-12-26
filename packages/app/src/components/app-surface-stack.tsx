import type { ReactNode } from "react";
import { View, type ViewStyle } from "react-native";
import { SheetHostScope } from "@/components/ui/isolated-bottom-sheet-modal";
import { WindowLayoutActionsHost } from "@/window-layout";

/**
 * Orders the root surface layers so vertical-bar actions paint above workspace chrome yet stay
 * inside SheetHostScope and beneath every overlay host (#13306).
 */
export function AppSurfaceStack({
  compact,
  style,
  children,
}: {
  compact: boolean;
  style: ViewStyle;
  children: readonly [workspaceChrome: ReactNode, overlayHosts: ReactNode];
}) {
  const [workspaceChrome, overlayHosts] = children;
  return (
    <SheetHostScope enabled={compact}>
      <View style={style}>
        {workspaceChrome}
        <WindowLayoutActionsHost />
        {overlayHosts}
      </View>
    </SheetHostScope>
  );
}
