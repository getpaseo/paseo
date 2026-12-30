import type { ReactElement, ReactNode } from "react";
import { StyleSheet as RNStyleSheet, View } from "react-native";
import { Portal, PortalHost } from "@gorhom/portal";

export const DND_OVERLAY_PORTAL_HOST = "dnd-overlay";

export function DragOverlayPortal({ children }: { children: ReactNode }): ReactElement {
  return <Portal hostName={DND_OVERLAY_PORTAL_HOST}>{children}</Portal>;
}

export function DragOverlayPortalHost(): ReactElement {
  return (
    <View collapsable={false} style={styles.host}>
      <PortalHost name={DND_OVERLAY_PORTAL_HOST} />
    </View>
  );
}

const styles = RNStyleSheet.create({
  host: {
    ...RNStyleSheet.absoluteFill,
    pointerEvents: "none",
  },
});
