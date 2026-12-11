import type { ReactNode } from "react";
import { ATTACHMENT_REMOVE_OVERHANG } from "@/components/attachment-pill";
import { ScrollView } from "@/components/ui/scroll-view";
import { StyleSheet } from "react-native-unistyles";

/**
 * The attachment pills above the composer's text, wrapped onto rows. The tray gives up
 * height before the text and toolbar do, and scrolls the pills it has no room for. A
 * scroll view clips what overhangs it, so the tray pads the pills' remove buttons into
 * view and pulls the padding back out with a negative margin to stay aligned.
 */
export function ComposerAttachmentTray({ children }: { children: ReactNode }) {
  return (
    <ScrollView
      style={styles.tray}
      contentContainerStyle={styles.pills}
      testID="composer-attachment-tray"
    >
      {children}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  tray: {
    flexGrow: 0,
    flexShrink: 1,
    marginTop: -ATTACHMENT_REMOVE_OVERHANG,
    marginLeft: -ATTACHMENT_REMOVE_OVERHANG,
  },
  pills: {
    paddingTop: ATTACHMENT_REMOVE_OVERHANG,
    paddingLeft: ATTACHMENT_REMOVE_OVERHANG,
    flexDirection: "row",
    gap: theme.spacing[2],
    flexWrap: "wrap",
  },
}));
