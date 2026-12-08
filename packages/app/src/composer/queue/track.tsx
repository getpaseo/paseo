import { useCallback, useMemo, type ReactElement, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import ArrowRightLeft from "lucide-react-native/icons/arrow-right-left";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import Bot from "lucide-react-native/icons/bot";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import Paperclip from "lucide-react-native/icons/paperclip";
import Pause from "lucide-react-native/icons/pause";
import Pencil from "lucide-react-native/icons/pencil";
import X from "lucide-react-native/icons/x";
import type { PaseoAgentQueueItem } from "@getpaseo/client";
import { useAgentQueue } from "@/agent-queue";
import { Button } from "@/components/ui/button";
import { mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { paneContentToolbarIconSize, ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { ScrollView } from "@/components/ui/scroll-view";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { SendBehavior } from "@/composer/input/state";
import { COMPOSER_PADDING_HORIZONTAL } from "@/composer/input/toolbar-rails";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import { selectAgentTurnPresentation, useSessionStore } from "@/stores/session-store";
import { ICON_SIZE } from "@/styles/theme";
import type { StreamItem } from "@/types/stream";
import {
  cancelQueuedMessage,
  editQueuedMessage,
  sendQueuedMessageNow,
  type RestoredQueuedMessage,
} from "./actions";
import { presentQueue, type QueueRowView } from "./view";

const ThemedArrowRightLeft = withUnistyles(ArrowRightLeft);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedBot = withUnistyles(Bot);
const ThemedGitPullRequest = withUnistyles(GitPullRequest);
const ThemedPaperclip = withUnistyles(Paperclip);
const ThemedPause = withUnistyles(Pause);
const ThemedPencil = withUnistyles(Pencil);
const ThemedX = withUnistyles(X);

/** A few rows and the top of the next, so a longer queue reads as scrollable. */
const QUEUE_MAX_HEIGHT = 240;
/** Keep ~2 rows readable on phones without crowding the conversation or composer. */
const QUEUE_MAX_HEIGHT_COMPACT = 140;

interface ComposerQueueTrackProps {
  serverId: string;
  agentId: string;
  /** The user's send behavior setting. Send now interrupts only when it is `interrupt`; otherwise it steers. */
  sendBehavior: SendBehavior;
  providerLabel: (provider: string) => string;
  onMessageSent?: () => void;
  onRestore: (message: RestoredQueuedMessage) => void;
  onAlreadySending: () => void;
  onError: (error: unknown) => void;
}

/** The messages the host holds for this agent, in the order it will send them. */
export function ComposerQueueTrack({
  serverId,
  agentId,
  sendBehavior,
  providerLabel,
  onMessageSent,
  onRestore,
  onAlreadySending,
  onError,
}: ComposerQueueTrackProps): ReactElement | null {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const { model, queue } = useAgentQueue(serverId, agentId);
  const titles = useSessionStore(useShallow(selectSenderTitles(queue.items, serverId)));
  const deliveredSelector = useMemo(
    () => createDeliveredQueueIdsSelector(queue.items, serverId, agentId),
    [agentId, queue.items, serverId],
  );
  const hiddenIdsList = useSessionStore(deliveredSelector);
  const hiddenIds = useMemo(
    () => (hiddenIdsList.length > 0 ? new Set(hiddenIdsList) : undefined),
    [hiddenIdsList],
  );
  const view = useMemo(
    () =>
      presentQueue(queue, {
        t,
        agentTitle: (senderId) => titles[senderId] ?? null,
        providerLabel,
        hiddenIds,
      }),
    [hiddenIds, providerLabel, queue, t, titles],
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
      const session = useSessionStore.getState().sessions[serverId];
      const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      const activeTurnId = selectAgentTurnPresentation(session, agentId).turnId;
      sendQueuedMessageNow({
        model,
        agentId,
        messageId,
        sendBehavior,
        submission: createMessageSubmissionWriter(serverId),
        activeTurnId,
        currentProvider: agent?.provider ?? null,
        currentModel: agent?.model ?? null,
        onMessageSent,
      }).catch(onError);
    },
    [agentId, model, onError, onMessageSent, sendBehavior, serverId],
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
          <LineIcon>
            <ThemedPause size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
          </LineIcon>
          <Text style={styles.muted}>{view.notice}</Text>
        </View>
      ) : null}
      {/* The frame sizes the list: a style on this ScrollView is dropped on web. */}
      <View style={[styles.rowsFrame, isCompact && styles.rowsFrameCompact]}>
        <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled>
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
        </ScrollView>
      </View>
    </View>
  );
}

/** An icon beside text that truncates keeps its size; the text gives up the width. */
function LineIcon({ children }: { children: ReactNode }): ReactElement {
  return <View style={styles.lineIcon}>{children}</View>;
}

function selectSenderTitles(items: readonly PaseoAgentQueueItem[], hostId: string) {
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

const DELIVERED_TOOL_CALL_PREFIXES = ["paseo-agent-message:", "paseo-change-request:"] as const;
const EMPTY_DELIVERED_QUEUE_IDS: string[] = [];
const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const streamDeliveredIdsCache = new WeakMap<readonly StreamItem[], ReadonlySet<string>>();

function indexStreamDeliveredIds(stream: readonly StreamItem[] | undefined): ReadonlySet<string> {
  if (!stream || stream.length === 0) return EMPTY_ID_SET;
  const cached = streamDeliveredIdsCache.get(stream);
  if (cached) return cached;
  const ids = new Set<string>();
  for (const entry of stream) {
    if (entry.kind === "user_message") {
      if (entry.clientMessageId) ids.add(entry.clientMessageId);
      if (entry.messageId) ids.add(entry.messageId);
      ids.add(entry.id);
      continue;
    }
    if (entry.kind === "tool_call" && entry.payload.source === "agent") {
      const callId = entry.payload.data.callId;
      for (const prefix of DELIVERED_TOOL_CALL_PREFIXES) {
        if (callId.startsWith(prefix)) {
          ids.add(callId.slice(prefix.length));
          break;
        }
      }
    }
  }
  streamDeliveredIdsCache.set(stream, ids);
  return ids;
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function createDeliveredQueueIdsSelector(
  items: readonly PaseoAgentQueueItem[],
  serverId: string,
  agentId: string,
) {
  if (items.length === 0) {
    return (): string[] => EMPTY_DELIVERED_QUEUE_IDS;
  }
  const queueIds = items.map((item) => item.id);
  let lastHead: readonly StreamItem[] | undefined;
  let lastTail: readonly StreamItem[] | undefined;
  let lastSubmissions: unknown;
  let lastResult: string[] = EMPTY_DELIVERED_QUEUE_IDS;
  let hasCached = false;

  return (state: ReturnType<typeof useSessionStore.getState>): string[] => {
    const session = state.sessions[serverId];
    const head = session?.agentStreamHead.get(agentId);
    const tail = session?.agentStreamTail.get(agentId);
    const submissions = session?.messageSubmissions.get(agentId);
    if (hasCached && head === lastHead && tail === lastTail && submissions === lastSubmissions) {
      return lastResult;
    }
    lastHead = head;
    lastTail = tail;
    lastSubmissions = submissions;
    hasCached = true;

    if (!session) {
      lastResult = EMPTY_DELIVERED_QUEUE_IDS;
      return lastResult;
    }

    const submissionIds =
      submissions && submissions.length > 0
        ? new Set(submissions.map((submission) => submission.clientMessageId))
        : EMPTY_ID_SET;
    const headIds = indexStreamDeliveredIds(head);
    const tailIds = indexStreamDeliveredIds(tail);

    const delivered: string[] = [];
    for (const id of queueIds) {
      if (submissionIds.has(id) || headIds.has(id) || tailIds.has(id)) {
        delivered.push(id);
      }
    }

    const next = delivered.length === 0 ? EMPTY_DELIVERED_QUEUE_IDS : delivered;
    if (!sameStringList(lastResult, next)) {
      lastResult = next;
    }
    return lastResult;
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
            <LineIcon>
              {row.icon === "change_request" ? (
                <ThemedGitPullRequest size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
              ) : (
                <ThemedBot size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
              )}
            </LineIcon>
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
            <LineIcon>
              <ThemedPaperclip size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
            </LineIcon>
            <Text style={styles.metaText}>{row.attachmentLabel}</Text>
          </View>
        ) : null}
        {row.switchLabel ? (
          <View style={styles.meta}>
            <LineIcon>
              <ThemedArrowRightLeft size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
            </LineIcon>
            <Text style={styles.metaText} numberOfLines={1}>
              {row.switchLabel}
            </Text>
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
  // The composer's height is capped. When it runs out, the queue gives up height and its rows
  // scroll before the message input shrinks.
  track: {
    flexShrink: 1000,
    minHeight: 0,
    gap: theme.spacing[2],
  },
  // Rows put their text on the composer's text rail: the same border, then the same padding.
  // The status line carries a clear border to land there too.
  status: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: COMPOSER_PADDING_HORIZONTAL,
    borderLeftWidth: theme.borderWidth[1],
    borderColor: "transparent",
  },
  muted: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  rowsFrame: {
    flexShrink: 1,
    minHeight: 0,
    maxHeight: QUEUE_MAX_HEIGHT,
  },
  rowsFrameCompact: {
    maxHeight: QUEUE_MAX_HEIGHT_COMPACT,
  },
  rows: {
    gap: theme.spacing[2],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingLeft: COMPOSER_PADDING_HORIZONTAL,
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
  lineIcon: {
    flexShrink: 0,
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
