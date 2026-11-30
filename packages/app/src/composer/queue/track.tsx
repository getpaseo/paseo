import { useCallback, useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import { ArrowUp, Bot, GitPullRequest, Paperclip, Pause, Pencil, X } from "lucide-react-native";
import type { PaseoAgentQueueItem } from "@getpaseo/client";
import { useAgentQueue } from "@/agent-queue";
import { Button } from "@/components/ui/button";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { paneContentToolbarIconSize, ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { SendBehavior } from "@/composer/input/state";
import { useSessionStore } from "@/stores/session-store";
import { ICON_SIZE } from "@/styles/theme";
import {
  cancelQueuedMessage,
  editQueuedMessage,
  sendQueuedMessageNow,
  type RestoredQueuedMessage,
} from "./actions";
import { presentQueue, type QueueRowView } from "./view";

const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedBot = withUnistyles(Bot);
const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedPaperclip = withUnistyles(Paperclip);
const ThemedPause = withUnistyles(Pause);
const ThemedPencil = withUnistyles(Pencil);
const ThemedX = withUnistyles(X);

interface ComposerQueueTrackProps {
  serverId: string;
  agentId: string;
  /** The user's send behavior setting. Send now steers or interrupts accordingly. */
  sendBehavior: SendBehavior;
  onRestore: (message: RestoredQueuedMessage) => void;
  onAlreadySending: () => void;
  onError: (error: unknown) => void;
}

/** The messages the host holds for this agent, in the order it will send them. */
export function ComposerQueueTrack({
  serverId,
  agentId,
  sendBehavior,
  onRestore,
  onAlreadySending,
  onError,
}: ComposerQueueTrackProps): ReactElement | null {
  const { t } = useTranslation();
  const { model, queue } = useAgentQueue(serverId, agentId);
  const titles = useSessionStore(useShallow(selectSenderTitles(queue.items, serverId)));
  const view = useMemo(
    () => presentQueue(queue, { t, agentTitle: (senderId) => titles[senderId] ?? null }),
    [queue, t, titles],
  );

  const handleEdit = useCallback(
    (messageId: string) => {
      editQueuedMessage({
        model,
        messageId,
        restore: onRestore,
        alreadySending: onAlreadySending,
      }).catch(onError);
    },
    [model, onRestore, onAlreadySending, onError],
  );
  const handleCancel = useCallback(
    (messageId: string) => {
      cancelQueuedMessage({ model, messageId, alreadySending: onAlreadySending }).catch(onError);
    },
    [model, onAlreadySending, onError],
  );
  const handleSendNow = useCallback(
    (messageId: string) => {
      sendQueuedMessageNow({ model, messageId, sendBehavior }).catch(onError);
    },
    [model, sendBehavior, onError],
  );

  const failedToLoad = queue.status === "error";
  if (view.rows.length === 0 && !failedToLoad) return null;

  return (
    <View style={styles.track}>
      {failedToLoad ? (
        <View style={styles.status}>
          <Text style={styles.muted}>{t("composer.queue.loadFailed")}</Text>
          <Button variant="ghost" size="sm" onPress={model.retry}>
            {t("composer.queue.retry")}
          </Button>
        </View>
      ) : null}
      {view.notice ? (
        <View style={styles.status}>
          <ThemedPause size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
          <Text style={styles.muted}>{view.notice}</Text>
        </View>
      ) : null}
      <View style={styles.rows} role="list" aria-label={t("composer.queue.title")}>
        {view.rows.map((row) => (
          <QueueRow
            key={row.id}
            row={row}
            onEdit={handleEdit}
            onCancel={handleCancel}
            onSendNow={handleSendNow}
          />
        ))}
      </View>
    </View>
  );
}

function selectSenderTitles(items: PaseoAgentQueueItem[], hostId: string) {
  return (state: ReturnType<typeof useSessionStore.getState>): Record<string, string> => {
    const titles: Record<string, string> = {};
    for (const { sender } of items) {
      if (sender.kind !== "agent_message" && sender.kind !== "agent_notification") continue;
      const session = state.sessions[sender.serverId ?? hostId];
      const agent =
        session?.agents.get(sender.agentId) ?? session?.agentDetails.get(sender.agentId);
      if (agent?.title) titles[sender.agentId] = agent.title;
    }
    return titles;
  };
}

function QueueRow({
  row,
  onEdit,
  onCancel,
  onSendNow,
}: {
  row: QueueRowView;
  onEdit: (messageId: string) => void;
  onCancel: (messageId: string) => void;
  onSendNow: (messageId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const iconSize = paneContentToolbarIconSize(isCompact);
  const handleEdit = useCallback(() => onEdit(row.id), [onEdit, row.id]);
  const handleCancel = useCallback(() => onCancel(row.id), [onCancel, row.id]);
  const handleSendNow = useCallback(() => onSendNow(row.id), [onSendNow, row.id]);

  return (
    <View style={styles.row} role="listitem">
      <View style={styles.body}>
        {row.label ? (
          <View style={styles.meta}>
            {row.icon === "change_request" ? (
              <ThemedGitPullRequest size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
            ) : (
              <ThemedBot size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
            )}
            <Text style={styles.metaText} numberOfLines={1}>
              {row.label}
            </Text>
          </View>
        ) : null}
        {row.preview ? (
          <Text style={styles.preview} numberOfLines={2} ellipsizeMode="tail">
            {row.preview}
          </Text>
        ) : null}
        {row.attachmentLabel ? (
          <View style={styles.meta}>
            <ThemedPaperclip size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
            <Text style={styles.metaText}>{row.attachmentLabel}</Text>
          </View>
        ) : null}
      </View>
      <View style={styles.actions}>
        {row.canEdit ? (
          <ToolbarButton
            label={t("composer.queue.edit")}
            tooltipSide="top"
            compact={isCompact}
            disabled={row.disabled}
            onPress={handleEdit}
          >
            <ThemedPencil size={iconSize} uniProps={mutedIconColorMapping} />
          </ToolbarButton>
        ) : null}
        <ToolbarButton
          label={t("composer.queue.sendNow")}
          tooltipSide="top"
          compact={isCompact}
          disabled={row.disabled}
          onPress={handleSendNow}
        >
          <ThemedArrowUp size={iconSize} uniProps={mutedIconColorMapping} />
        </ToolbarButton>
        <ToolbarButton
          label={t("composer.queue.cancel")}
          tooltipSide="top"
          compact={isCompact}
          disabled={row.disabled}
          onPress={handleCancel}
        >
          <ThemedX size={iconSize} uniProps={mutedIconColorMapping} />
        </ToolbarButton>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  track: {
    gap: theme.spacing[2],
  },
  // Lines up with the text inside the rows, which sits behind their border and padding.
  status: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  muted: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  rows: {
    gap: theme.spacing[2],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[3],
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  body: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  meta: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  metaText: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  preview: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
}));
