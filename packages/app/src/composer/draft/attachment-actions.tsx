import { buildComposerTargetKey } from "@/composer/target-key";
import { useRef } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { CHAT_COLUMN_RAIL_DATASET } from "@/chat-rail";
import type { UserComposerAttachment } from "@/attachments/types";
import { ComposerDraftActionPill } from "@/composer/draft/action-pill";
import { ComposerImportPill } from "@/composer/draft/import-pill";
import { COMPOSER_PILL_CLEARANCE } from "@/composer/pill-styles";
import { usePluginAttachmentPicker } from "@/plugins";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";

interface DraftAttachmentActionsProps {
  serverId: string;
  tabId: string;
  isCompact: boolean;
  attachments: UserComposerAttachment[];
  onChangeAttachments: (attachments: UserComposerAttachment[]) => void;
  onOpenImportSheet?: () => void;
}

export function DraftAttachmentActions({
  serverId,
  tabId,
  isCompact,
  attachments,
  onChangeAttachments,
  onOpenImportSheet,
}: DraftAttachmentActionsProps) {
  const connected = useHostRuntimeIsConnected(serverId);
  const anchorRef = useRef<View | null>(null);
  const pluginAttachments = usePluginAttachmentPicker({
    serverId,
    targetKey: buildComposerTargetKey(serverId, tabId),
    attachments,
    onChangeAttachments,
    anchorRef,
  });

  if (!onOpenImportSheet && pluginAttachments.newAgentShortcutItems.length === 0) return null;

  return (
    <View
      style={[styles.row, isCompact ? styles.rowCompact : styles.rowWide]}
      dataSet={CHAT_COLUMN_RAIL_DATASET}
    >
      <View ref={anchorRef} style={styles.content}>
        {onOpenImportSheet ? <ComposerImportPill onPress={onOpenImportSheet} /> : null}
        {pluginAttachments.newAgentShortcutItems.map((item) => (
          <ComposerDraftActionPill
            key={item.id}
            testID={`composer-draft-attachment-source-${item.id}`}
            label={item.label}
            icon={item.icon}
            onPress={item.onSelect}
            disabled={!connected || item.disabled}
          />
        ))}
      </View>
      {pluginAttachments.picker}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    width: "100%",
    paddingHorizontal: theme.spacing[4],
    alignItems: "center",
  },
  rowCompact: { paddingVertical: COMPOSER_PILL_CLEARANCE.compact },
  rowWide: { paddingVertical: COMPOSER_PILL_CLEARANCE.wide },
  content: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
}));
