import { ChatFind, ChatFindExpansion } from "@/agent-stream/chat-find";
import { permissionRequestTitle } from "@/agent-stream/permission-title";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useRetainedValue } from "@/hooks/use-retained-value";
import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  View,
  Text,
  Pressable,
  Platform,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useMutation } from "@tanstack/react-query";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import Check from "lucide-react-native/icons/check";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import MessageSquare from "lucide-react-native/icons/message-square";
import X from "lucide-react-native/icons/x";
import {
  AssistantMessage,
  SpeakMessage,
  UserMessage,
  Notification,
  ToolCall,
  TodoListCard,
  CompactionMarker,
  ProviderSwitchMarker,
  MessageOuterSpacingProvider,
  type InlinePathTarget,
} from "@/components/message";
import { PlanCard } from "@/components/plan-card";
import { PlanReviewForm } from "./plan-review-form";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import type { PendingMessageSubmission } from "@/composer/submission/model";
import type { TurnPresentation } from "@/timeline/turn-liveness";
import type { PendingPermission } from "@/types/shared";
import type {
  AgentCapabilityFlags,
  AgentPermissionAction,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import { useSessionStore } from "@/stores/session-store";
import { useRevealedText } from "@/hooks/use-revealed-text";
import { buildAbsoluteExplorerPath } from "@/utils/explorer-paths";
import type { WorkspaceRef } from "@/workspace/ref";
import { useLoadOlderAgentHistory } from "@/hooks/use-load-older-agent-history";
import { resolveContentMaxWidth, useSettings } from "@/hooks/use-settings";
import type { ToastApi } from "@/components/toast-host";
import { isPromptInActiveSegment } from "@/components/rewind/use-rewind-capabilities";
import { returnToTimelineTail } from "./timeline-tail-navigation";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ToolCallDetailsContent } from "@/components/tool-call-details";
import { QuestionFormCard } from "@/components/question-form-card";
import {
  ToolCallExpansionContext,
  useAgentToolCallExpansion,
  useExpandedToolCallGroups,
} from "@/tool-calls/expansion-context";
import {
  UserMessageExpansionContext,
  useAgentUserMessageExpansion,
} from "@/components/user-message/expansion-context";
import { ToolCallSheetProvider } from "@/components/tool-call-sheet";
import { createStreamPresentation } from "./presentation";
import { useUserAttribution } from "./use-user-attribution";
import { isGroupableToolCall } from "@/tool-calls/detail-level/grouping";
import {
  TOOL_CALL_RUN_DETAIL_MAX_HEIGHT,
  ToolCallRunRow,
} from "@/tool-calls/detail-level/overview/view";
import { IndentRail } from "@/components/indent-rail";
import type { LiveTurnInfo } from "./turn-collapse/model";
import { TurnSummaryLine } from "./turn-collapse/summary-line";
import { type AgentStreamRenderModel, buildAgentStreamRenderModel } from "./model";
import { resolveStreamRenderStrategy } from "./strategy-resolver";
import { getInitialEndPinMode } from "./native-end-pin";
import { type StreamSegmentRenderers, type StreamViewportHandle } from "./strategy";
import { renderStreamRow, type RenderStreamItem } from "./stream-row";
import { type NearBottom, useIsNearBottom, useNearBottom } from "./near-bottom";
import { ChatOutlineRail } from "@/agent-stream/chat-outline/rail";
import { useChatOutline } from "@/agent-stream/chat-outline/use-chat-outline";
import { CHAT_COLUMN_RAIL_DATASET, useChatOutlineRail } from "@/chat-rail";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import {
  CompletedTurnFooterRow,
  TurnFooter,
  TURN_FOOTER_BOTTOM_SPACING,
  type AssistantTurnForkHandler,
  type InFlightTurnForkHandler,
  type TurnContentStrategy,
} from "./turn-footer";
import { resolveBottomOverlayTailInset } from "./bottom-overlay-inset";
import { layoutStream, type StreamLayoutItem } from "./layout";
import {
  type BottomAnchorLocalRequest,
  type BottomAnchorRouteRequest,
} from "./bottom-anchor-controller";
import { createAssistantImageOccurrenceKey } from "@/assistant-image/acquisition-cache";
import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { AssistantSelectionCopySurface } from "@/assistant-selection-copy/surface";
import { AssistantFileLinkResolverProvider, createInlinePathOpener } from "@/assistant-file-links";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import {
  createWorkspaceFileTabTarget,
  type WorkspaceFileLocation,
  type OpenFileDisposition,
  type WorkspaceFileOpenRequest,
} from "@/workspace/file-open";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useForkAgent } from "@/hooks/use-fork-agent";
import { isWeb } from "@/constants/platform";
import type { Theme } from "@/styles/theme";
import { recordRenderProfileReasons } from "@/utils/render-profiler";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { isLoadedHistoryWithinAutoLoadBudget } from "./history-start-pagination";
import { useStreamHistoryWindow } from "./use-stream-history-window";
import { PluginMarkdownSurface } from "@/plugins/markdown-surface";
import { PluginTimelineItemView, useInstalledTimelineTransform } from "@/plugins/timeline";
import { PluginChatFooterItems, useInsidePluginChatFooter } from "@/plugins/chat-footer-items";
import { useInstalledPlugins } from "@/plugins/registry";

function renderLiveAuxiliaryNode(input: {
  pendingPermissions: ReactNode;
  turnFooter: ReactNode;
}): ReactNode {
  if (!input.pendingPermissions && !input.turnFooter) {
    return null;
  }
  return (
    <>
      {input.turnFooter}
      {input.pendingPermissions ? (
        <View style={stylesheet.contentWrapper}>
          <View style={stylesheet.listHeaderContent}>{input.pendingPermissions}</View>
        </View>
      ) : null}
    </>
  );
}

/**
 * Where a row sits in an opened turn: its summary line's row, a row inside the turn, or the
 * turn's last row. The rail runs through the gaps between them so the turn reads as one block.
 */
type TurnIndent = "none" | "openedHost" | "nested" | "lastNested";

function renderStreamItemWithTurnFooter(input: {
  content: ReactNode;
  layoutItem: StreamLayoutItem;
  turnIndent: TurnIndent;
  strategy: TurnContentStrategy;
  supportsTimelineCursor: boolean;
  onForkAssistantTurn?: AssistantTurnForkHandler;
}): ReactNode {
  if (!input.content) {
    return null;
  }

  const footerHost = input.layoutItem.completedFooter;
  const footer = footerHost ? (
    <CompletedTurnFooterRow
      strategy={input.strategy}
      items={footerHost.items}
      timing={footerHost.timing}
      startIndex={footerHost.startIndex}
      turnMetrics={footerHost.turnMetrics}
      nextTurnCursor={input.layoutItem.belowItem?.timelineCursor}
      supportsTimelineCursor={input.supportsTimelineCursor}
      onForkAssistantTurn={input.onForkAssistantTurn}
    />
  ) : null;
  const content = (
    <StreamItemWrapper gapBelow={input.layoutItem.gapBelow} turnIndent={input.turnIndent}>
      {input.content}
    </StreamItemWrapper>
  );

  if (input.layoutItem.frameOrder === "footer-then-content") {
    return (
      <>
        {footer}
        {content}
      </>
    );
  }

  return (
    <>
      {content}
      {footer}
    </>
  );
}

function renderListEmptyComponent(input: {
  renderModel: AgentStreamRenderModel;
  emptyStateStyle: StyleProp<ViewStyle>;
  emptyText: string;
}): ReactNode {
  if (
    input.renderModel.boundary.hasVirtualizedHistory ||
    input.renderModel.boundary.hasMountedHistory ||
    input.renderModel.boundary.hasLiveHead ||
    input.renderModel.auxiliary.pendingPermissions ||
    input.renderModel.auxiliary.turnFooter
  ) {
    return null;
  }

  return (
    <View style={input.emptyStateStyle}>
      <Text style={stylesheet.emptyStateText}>{input.emptyText}</Text>
    </View>
  );
}

export interface AgentStreamViewHandle {
  scrollToBottom(reason?: BottomAnchorLocalRequest["reason"]): void;
  prepareForViewportChange(): void;
}

/**
 * True when the active stream viewport synchronously pins cached history to the end before Frame 1
 * paints, so the host pane can render cached history visible on Commit 1 without a loading cover.
 */
export function hasSynchronousInitialStreamPlacement(): boolean {
  return !isWeb && getInitialEndPinMode() === "synchronous";
}

export interface AgentStreamViewProps {
  agentId: string;
  serverId?: string;
  workspace?: WorkspaceRef;
  context: AgentScreenAgent;
  streamItems: StreamItem[];
  streamHead?: StreamItem[];
  pendingPermissions: Map<string, PendingPermission>;
  pendingMessageSubmissions?: readonly PendingMessageSubmission[];
  turnPresentation: TurnPresentation;
  routeBottomAnchorRequest?: BottomAnchorRouteRequest | null;
  isAuthoritativeHistoryReady?: boolean;
  isInitialHistoryLoading?: boolean;
  revealInitialHistory?: boolean;
  suppressInitialHide?: boolean;
  /** When supplied, the host pane owns the full-pane initial-fill loading overlay. */
  onInitialHistoryVisibilityChange?: (visible: boolean) => void;
  /** Tail space required by a transparent overlay rendered at the bottom edge. */
  bottomOverlayTailClearance?: number;
  /** Bottom offset required for controls floating above that overlay. */
  bottomOverlayControlClearance?: number;
  toast?: ToastApi | null;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  onOpenWorkspaceDirectory?: (directoryPath: string) => void;
  readOnly?: boolean;
  historyPagination?: {
    hasOlder: boolean;
    isLoadingOlder: boolean;
    progressKey: string | null;
    onLoadOlder: () => boolean | Promise<boolean>;
  };
}

const AGENT_CAPABILITY_FLAG_KEYS: (keyof AgentCapabilityFlags)[] = [
  "supportsStreaming",
  "supportsSessionPersistence",
  "supportsDynamicModes",
  "supportsMcpServers",
  "supportsReasoningStream",
  "supportsToolInvocations",
  "supportsRewindConversation",
  "supportsRewindFiles",
  "supportsRewindBoth",
];

const EMPTY_STREAM_HEAD: StreamItem[] = [];

/** The workspace the stream is mounted in, else the one its agent record names. */
function resolveStreamWorkspaceId({
  context,
  workspace,
}: Pick<AgentStreamViewProps, "context" | "workspace">) {
  return workspace?.workspaceId ?? context.workspaceId;
}

/**
 * Where the stream's code blocks are. A read-only stream is a provider subagent's transcript,
 * whose ID names no agent, so its blocks are only in the workspace.
 */
function codeBlockPlace({
  agentId,
  context,
  workspace,
  readOnly,
}: Pick<AgentStreamViewProps, "agentId" | "context" | "workspace" | "readOnly">) {
  return {
    workspaceId: resolveStreamWorkspaceId({ context, workspace }),
    agentId: readOnly ? undefined : agentId,
  };
}

const EMPTY_PENDING_MESSAGE_SUBMISSIONS: readonly PendingMessageSubmission[] = [];

function resolveBottomOverlayControlOffset(clearance: number | undefined): number {
  return Math.max(16, clearance ?? 0);
}

/**
 * Owns the reader's turn disclosure. `expandedTurnHostIds` holds the turns the reader opened.
 * `unfoldedCallIds` holds call IDs from turns that ended while the reader had a tool call or
 * group open inside them: those turns stay as they ran, since folding would move the rows being
 * read. Scroll position never keeps a finished turn open; the reading anchor absorbs the fold.
 */
function useTurnCollapseControl(input: {
  agentId: string;
  toolCallExpansion: ReturnType<typeof useAgentToolCallExpansion>;
}) {
  const [expandedTurnHostIds, setExpandedTurnHostIds] = useState<ReadonlySet<string>>(new Set());
  const [unfoldedCallIds, setUnfoldedCallIds] = useState<ReadonlySet<string>>(new Set());
  const [trackedAgentId, setTrackedAgentId] = useState(input.agentId);
  const [trackedLiveTurn, setTrackedLiveTurn] = useState<LiveTurnInfo | null>(null);

  const syncLiveTurn = useCallback(
    (nextLiveTurn: LiveTurnInfo | null) => {
      if (trackedAgentId !== input.agentId) {
        setTrackedAgentId(input.agentId);
        setTrackedLiveTurn(nextLiveTurn);
        if (expandedTurnHostIds.size > 0) setExpandedTurnHostIds(new Set());
        if (unfoldedCallIds.size > 0) setUnfoldedCallIds(new Set());
        return;
      }
      if (trackedLiveTurn === null && nextLiveTurn === null) return;
      const sameRunningSegment =
        trackedLiveTurn !== null &&
        nextLiveTurn !== null &&
        (trackedLiveTurn.segmentKey === nextLiveTurn.segmentKey ||
          (trackedLiveTurn.callIds.length > 0 &&
            nextLiveTurn.callIds.includes(trackedLiveTurn.callIds[0]!)));
      if (!sameRunningSegment) {
        if (trackedLiveTurn && input.toolCallExpansion.hasOpenDisclosure(trackedLiveTurn.callIds)) {
          // Record the ended segment's own tool call IDs so it stays unfolded across both
          // steering (same runtime turnId) and later older-page prompt arrival, without leaking
          // onto a steered follow-up segment that inherits `turn:<turnId>`.
          const next = new Set(unfoldedCallIds);
          let changed = false;
          for (const callId of trackedLiveTurn.callIds) {
            if (!next.has(callId)) {
              next.add(callId);
              changed = true;
            }
          }
          if (changed) setUnfoldedCallIds(next);
        }
        setTrackedLiveTurn(nextLiveTurn);
        return;
      }
      if (
        trackedLiveTurn &&
        nextLiveTurn &&
        (trackedLiveTurn.segmentKey !== nextLiveTurn.segmentKey ||
          trackedLiveTurn.callIds.length !== nextLiveTurn.callIds.length)
      ) {
        setTrackedLiveTurn(nextLiveTurn);
      }
    },
    [
      expandedTurnHostIds,
      input.agentId,
      input.toolCallExpansion,
      trackedAgentId,
      trackedLiveTurn,
      unfoldedCallIds,
    ],
  );

  const setTurnExpanded = useCallback((hostId: string, expanded: boolean) => {
    setExpandedTurnHostIds((previous) => {
      if (previous.has(hostId) === expanded) return previous;
      const next = new Set(previous);
      if (expanded) next.add(hostId);
      else next.delete(hostId);
      return next;
    });
  }, []);

  return { expandedTurnHostIds, unfoldedCallIds, syncLiveTurn, setTurnExpanded };
}

// Keep entry/exit animations off on Android due to RN dispatchDraw crashes
// tracked in react-native-reanimated#8422.
const shouldDisableEntryExitAnimations = Platform.OS === "android";
const scrollIndicatorFadeIn = shouldDisableEntryExitAnimations ? undefined : FadeIn.duration(200);
const scrollIndicatorFadeOut = shouldDisableEntryExitAnimations ? undefined : FadeOut.duration(200);

function ScrollToBottomButton({
  nearBottom,
  isTimelineDetached,
  bottomOffset,
  onPress,
}: {
  nearBottom: NearBottom;
  isTimelineDetached: boolean;
  bottomOffset: number;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  const isNearBottom = useIsNearBottom(nearBottom);
  const containerStyle = useMemo(
    () => [stylesheet.scrollToBottomContainer, { bottom: bottomOffset }],
    [bottomOffset],
  );
  if (isNearBottom && !isTimelineDetached) return null;
  return (
    <View style={containerStyle} dataSet={CHAT_COLUMN_RAIL_DATASET} pointerEvents="box-none">
      <Animated.View entering={scrollIndicatorFadeIn} exiting={scrollIndicatorFadeOut}>
        <Pressable
          style={stylesheet.scrollToBottomButton}
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={t("agentStream.scrollToBottom")}
          testID="scroll-to-bottom-button"
        >
          <ChevronDown size={24} color={stylesheet.scrollToBottomIcon.color} />
        </Pressable>
      </Animated.View>
    </View>
  );
}

function hasLeadingPartialTurnSummary(items: readonly StreamItem[]): boolean {
  const first = items[0];
  return first?.kind === "turn_summary" && first.isPartial === true;
}

function resolveOlderHistoryProgressKey(
  remoteProgressKey: string | null,
  historyWindowStart: number,
  hasLocalHistory: boolean,
): string | null {
  if (hasLocalHistory) {
    return `${remoteProgressKey ?? "local"}:${historyWindowStart}`;
  }
  if (remoteProgressKey === null) {
    return null;
  }
  return `${remoteProgressKey}:${historyWindowStart}`;
}

const AgentStreamViewComponent = forwardRef<AgentStreamViewHandle, AgentStreamViewProps>(
  function AgentStreamView(
    {
      agentId,
      serverId,
      workspace,
      context,
      streamItems,
      streamHead: providedStreamHead,
      pendingPermissions,
      pendingMessageSubmissions = EMPTY_PENDING_MESSAGE_SUBMISSIONS,
      turnPresentation,
      routeBottomAnchorRequest = null,
      isAuthoritativeHistoryReady = true,
      isInitialHistoryLoading,
      revealInitialHistory,
      suppressInitialHide,
      onInitialHistoryVisibilityChange,
      bottomOverlayTailClearance = 0,
      bottomOverlayControlClearance,
      toast,
      onOpenWorkspaceFile,
      onOpenWorkspaceDirectory,
      readOnly = false,
      historyPagination,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const autoExpandReasoning = useSettings((settings) => settings.autoExpandReasoning);
    const chatDisplay = useSettings((settings) => settings.chatDisplay);
    const contentMaxWidth = useSettings(resolveContentMaxWidth);
    const viewportRef = useRef<StreamViewportHandle | null>(null);
    const pendingClientMessageIds = useMemo(
      () => new Set(pendingMessageSubmissions.map((submission) => submission.clientMessageId)),
      [pendingMessageSubmissions],
    );
    const isMobile = useIsCompactFormFactor();
    const streamRenderStrategy = useMemo(
      () =>
        resolveStreamRenderStrategy({
          platform: Platform.OS,
          isMobileBreakpoint: isMobile,
        }),
      [isMobile],
    );
    const nearBottom = useNearBottom(agentId);
    const [expandedInlineToolCallIds, setExpandedInlineToolCallIds] = useState<Set<string>>(
      new Set(),
    );
    const toolCallExpansion = useAgentToolCallExpansion(agentId);
    const userMessageExpansion = useAgentUserMessageExpansion(agentId);
    const expandedToolCallGroups = useExpandedToolCallGroups(toolCallExpansion);
    // Get serverId (fallback to agent's serverId if not provided)
    const resolvedServerId = serverId ?? context.serverId ?? "";
    const transformTimelineItem = useInstalledTimelineTransform(resolvedServerId);

    const client = useSessionStore((state) => state.sessions[resolvedServerId]?.client ?? null);
    const sessionStreamHead = useSessionStore((state) =>
      state.sessions[resolvedServerId]?.agentStreamHead?.get(agentId),
    );
    const streamHead = providedStreamHead ?? sessionStreamHead;
    const forkAgent = useForkAgent({ serverId: resolvedServerId, toast, readOnly });
    const supportsAgentForkContextCursor = useSessionStore(
      (state) =>
        state.sessions[resolvedServerId]?.serverInfo?.features?.agentForkContextCursor === true,
    );
    const timelineEpoch = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.agentTimelineCursor.get(agentId)?.epoch ?? null,
    );
    const timelineRewindSeq = useSessionStore((state) => {
      const rewind = state.sessions[resolvedServerId]?.agentTimelineLatestRewind.get(agentId);
      return rewind && rewind.epoch === timelineEpoch ? rewind.seq : null;
    });
    const isTimelineDetached = useSessionStore(
      (state) => state.sessions[resolvedServerId]?.agentTimelineHasNewer.get(agentId) === true,
    );

    const workspaceId = resolveStreamWorkspaceId({ context, workspace });
    const workspaceRoot = context.cwd?.trim() || "";
    const agentHistoryPagination = useLoadOlderAgentHistory({
      serverId: resolvedServerId,
      agentId,
      toast,
    });
    const {
      isLoadingOlder: remoteIsLoadingOlder,
      hasOlder: remoteHasOlder,
      progressKey: remoteProgressKey,
      loadOlder: loadRemoteOlder,
    } = historyPagination
      ? {
          isLoadingOlder: historyPagination.isLoadingOlder,
          hasOlder: historyPagination.hasOlder,
          progressKey: historyPagination.progressKey,
          loadOlder: historyPagination.onLoadOlder,
        }
      : agentHistoryPagination;

    const isActive = useRetainedPanelActive();
    const openInlineFile = useStableEvent(
      (location: WorkspaceFileLocation, disposition: OpenFileDisposition) => {
        if (onOpenWorkspaceFile) {
          onOpenWorkspaceFile({ location, disposition });
        } else if (context.workspaceId) {
          navigateToWorkspace({
            serverId: resolvedServerId,
            workspaceId: context.workspaceId,
            target: createWorkspaceFileTabTarget(location),
          });
        }
      },
    );
    const openInlineDirectory = useStableEvent((directoryPath: string) => {
      const targetPath = workspaceRoot
        ? buildAbsoluteExplorerPath({ workspaceRoot, entryPath: directoryPath })
        : directoryPath;
      onOpenWorkspaceDirectory?.(targetPath);
    });
    const openInlineOutsideDirectory = useOpenOutsideWorkspaceFolder(resolvedServerId);
    const inlinePathOpener = useMemo(
      () =>
        createInlinePathOpener({
          workspaceRoot,
          resolveRelativeFiles: true,
          client,
          openFile: openInlineFile,
          openDirectory: openInlineDirectory,
          openOutsideDirectory: openInlineOutsideDirectory,
        }),
      [workspaceRoot, client, openInlineFile, openInlineDirectory, openInlineOutsideDirectory],
    );
    useEffect(() => {
      if (!isActive) inlinePathOpener.cancel();
      return () => inlinePathOpener.cancel();
    }, [inlinePathOpener, isActive]);
    const handleInlinePathPress = useStableEvent(
      (target: InlinePathTarget, disposition: OpenFileDisposition) => {
        if (isActive) void inlinePathOpener.open(target, disposition);
      },
    );

    const handleToolCallOpenFile = useStableEvent((filePath: string) => {
      handleInlinePathPress({ raw: filePath, path: filePath }, "preferred");
    });

    const handleForkAssistantTurn: AssistantTurnForkHandler = useStableEvent(
      async ({ target, boundary }) => {
        await forkAgent({
          agentId,
          agent: context,
          workspaceId: context.workspaceId,
          target,
          boundary,
        });
      },
    );

    // The in-flight turn forks with no boundary at all: `buildAgentForkContextAttachment`
    // walks back from the newest timeline row when neither boundary field is given, so the
    // fork carries everything up to now, including the response still streaming
    // in front of the user.
    const handleForkInFlightTurn: InFlightTurnForkHandler = useStableEvent(async (target) => {
      await forkAgent({
        agentId,
        agent: context,
        workspaceId: context.workspaceId,
        target,
      });
    });

    // Freeze stream presentation while this tab slot is hidden to prevent offscreen
    // cell-window and turn-lifecycle renders from background agents.
    // When isActive flips back to true, the context change triggers a re-render and
    // the component reads the current (fresh) streamItems/streamHead from props.
    const effectiveStreamItems = useRetainedValue(streamItems, isActive);
    const effectiveStreamHead = useRetainedValue(streamHead, isActive);
    const effectiveTurnPresentation = useRetainedValue(turnPresentation, isActive);
    const isTurnActive = effectiveTurnPresentation.isActive;
    const turnCollapse = useTurnCollapseControl({
      agentId,
      toolCallExpansion,
    });
    const { expandedTurnHostIds, unfoldedCallIds } = turnCollapse;
    const pendingPermissionItems = useMemo(
      () => Array.from(pendingPermissions.values()).filter((perm) => perm.agentId === agentId),
      [pendingPermissions, agentId],
    );

    const presentStream = useMemo(() => createStreamPresentation(), []);
    const presentation = useMemo(
      () =>
        presentStream({
          tail: effectiveStreamItems,
          head: effectiveStreamHead ?? EMPTY_STREAM_HEAD,
          transform: transformTimelineItem,
          display: chatDisplay,
          autoExpandReasoning,
          expandedTurnHostIds,
          unfoldedCallIds,
          isTurnActive,
          activeTurnId: effectiveTurnPresentation.turnId,
          hasPendingPermission: pendingPermissionItems.length > 0,
          hasOlderHistory: remoteHasOlder,
        }),
      [
        presentStream,
        pendingPermissionItems.length,
        effectiveStreamItems,
        effectiveStreamHead,
        transformTimelineItem,
        chatDisplay,
        autoExpandReasoning,
        expandedTurnHostIds,
        unfoldedCallIds,
        isTurnActive,
        effectiveTurnPresentation.turnId,
        remoteHasOlder,
      ],
    );
    turnCollapse.syncLiveTurn(presentation.turns.liveTurn);
    const userAttribution = useUserAttribution(resolvedServerId, presentation);
    const {
      start: historyWindowStart,
      hasLocalHistory,
      revealLoadedHistory,
      loadOlder,
    } = useStreamHistoryWindow({
      items: presentation.tail,
      loadRemoteOlder,
    });
    const isLoadingOlder = remoteIsLoadingOlder;
    const hasOlder = hasLocalHistory || remoteHasOlder;
    const leadingPartialTurn = hasLeadingPartialTurnSummary(presentation.tail);
    const canAutoLoadOlderHistory = useMemo(
      () => !leadingPartialTurn && isLoadedHistoryWithinAutoLoadBudget(effectiveStreamItems),
      [effectiveStreamItems, leadingPartialTurn],
    );
    const progressKey = resolveOlderHistoryProgressKey(
      remoteProgressKey,
      historyWindowStart,
      hasLocalHistory,
    );

    const baseRenderModel = useMemo(() => {
      return buildAgentStreamRenderModel({
        isTurnActive,
        activeTurnStartedAt: effectiveTurnPresentation.startedAt,
        tail: presentation.tail,
        head: presentation.head,
        platform: isWeb ? "web" : "native",
        isMobileBreakpoint: isMobile,
        historyStart: historyWindowStart,
      });
    }, [
      isMobile,
      isTurnActive,
      presentation.head,
      presentation.tail,
      effectiveTurnPresentation.startedAt,
      historyWindowStart,
    ]);
    const streamLayout = useMemo(
      () =>
        layoutStream({
          strategy: streamRenderStrategy,
          isTurnActive,
          history: baseRenderModel.history,
          liveHead: baseRenderModel.segments.liveHead,
          timingByItemId: baseRenderModel.turnTiming.byItemId,
        }),
      [
        baseRenderModel.history,
        baseRenderModel.segments.liveHead,
        baseRenderModel.turnTiming.byItemId,
        isTurnActive,
        streamRenderStrategy,
      ],
    );
    const handleTimelineHistoryLoadError = useCallback(() => {
      toast?.error(t("agentStream.historyLoadFailed"));
    }, [t, toast]);
    // Chat find and the chat outline address messages, and an assistant message is a
    // group of block rows, so these hold message ids and never row ids. Only the head
    // changes per streamed delta, so the history set is keyed on mounted history alone.
    const mountedHistoryMessageIds = useMemo(
      () => new Set(baseRenderModel.history.map(getStreamItemMessageId)),
      [baseRenderModel.history],
    );
    const mountedMessageIds = useMemo(() => {
      const liveHeadMessageIds = new Set(
        baseRenderModel.segments.liveHead.map(getStreamItemMessageId),
      );
      return {
        has: (messageId: string) =>
          mountedHistoryMessageIds.has(messageId) || liveHeadMessageIds.has(messageId),
      };
    }, [baseRenderModel.segments.liveHead, mountedHistoryMessageIds]);
    const outlineRail = useChatOutlineRail();
    const outlineInset = outlineRail.inset;
    const chatOutline = useChatOutline({
      agentId,
      serverId: resolvedServerId,
      timelineEpoch,
      tail: effectiveStreamItems,
      head: effectiveStreamHead,
      enabled: outlineRail.enabled,
      viewportRef,
      onJumpError: handleTimelineHistoryLoadError,
      mountedHistoryMessageIds,
      revealLoadedMessage: revealLoadedHistory,
    });

    useImperativeHandle(
      ref,
      () => ({
        scrollToBottom(reason = "jump-to-bottom") {
          viewportRef.current?.scrollToBottom(reason);
        },
        prepareForViewportChange() {
          viewportRef.current?.prepareForViewportChange();
        },
      }),
      [],
    );

    const scrollToBottom = useCallback(() => {
      if (!isTimelineDetached) {
        viewportRef.current?.scrollToBottom("jump-to-bottom");
        return;
      }
      void returnToTimelineTail({
        fetchTail: () =>
          getHostRuntimeStore().fetchAgentTimeline(resolvedServerId, agentId, {
            ...planTimelineTailFetch(),
          }),
        scrollToBottom: () => viewportRef.current?.scrollToBottom("jump-to-bottom"),
        onError: handleTimelineHistoryLoadError,
      });
    }, [agentId, handleTimelineHistoryLoadError, isTimelineDetached, resolvedServerId]);

    const setInlineDetailsExpanded = useCallback(
      (itemId: string, expanded: boolean) => {
        if (!streamRenderStrategy.shouldDisableParentScrollOnInlineDetailsExpansion()) {
          return;
        }
        setExpandedInlineToolCallIds((previous) => {
          const next = new Set(previous);
          if (expanded) {
            next.add(itemId);
          } else {
            next.delete(itemId);
          }
          return next;
        });
      },
      [streamRenderStrategy],
    );

    // The summary line holds its row around this; chat find opens a turn without a hold.
    const { setTurnExpanded } = turnCollapse;
    // Chat find reveals a match inside a collapsed turn by opening the turn first.
    const revealLoadedMessage = useStableEvent((messageId: string): boolean => {
      const disclosureKey = presentation.turns.disclosureKeyByFoldedMessageId.get(messageId);
      if (disclosureKey && !expandedTurnHostIds.has(disclosureKey)) {
        setTurnExpanded(disclosureKey, true);
        return true;
      }
      return revealLoadedHistory(messageId);
    });
    // Read through a stable event so a collapse rerun does not change the renderer identity;
    // nested rows are revised through `historyRowRevision`.
    const getTurnIndent = useStableEvent((layoutItem: StreamLayoutItem): TurnIndent => {
      const { nestedItemIds } = presentation.turns;
      const { item } = layoutItem;
      if (nestedItemIds.has(item.id)) {
        const below = layoutItem.belowItem;
        return below && nestedItemIds.has(below.id) ? "nested" : "lastNested";
      }
      return item.kind === "turn_summary" && item.expanded ? "openedHost" : "none";
    });

    const setToolCallGroupExpanded = toolCallExpansion.setGroupExpanded;

    const activeSegmentStartSeq = useSessionStore(
      (state) =>
        state.sessions[resolvedServerId]?.agentTimelineCursor.get(agentId)?.activeSegmentStartSeq ??
        0,
    );

    const renderUserMessageItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "user_message" }>) => {
        const canRewindPrompt = isPromptInActiveSegment(item.timelineCursor, activeSegmentStartSeq);
        const attribution = userAttribution.describe(
          item,
          layoutItem.aboveItem?.kind === "user_message" ? layoutItem.aboveItem : null,
          layoutItem.belowItem?.kind === "user_message" ? layoutItem.belowItem : null,
        );
        return (
          <UserMessage
            itemId={item.id}
            serverId={resolvedServerId}
            agentId={agentId}
            messageId={item.messageId}
            message={item.text}
            sender={item.sender}
            author={attribution.author}
            images={item.images}
            attachments={item.attachments}
            timestamp={item.timestamp.getTime()}
            capabilities={canRewindPrompt ? context.capabilities : undefined}
            client={client}
            isFirstInGroup={layoutItem.isFirstInUserGroup || attribution.startsRun}
            isLastInGroup={layoutItem.isLastInUserGroup || attribution.endsRun}
            isPending={
              item.clientMessageId !== undefined &&
              pendingClientMessageIds.has(item.clientMessageId)
            }
          />
        );
      },
      [
        activeSegmentStartSeq,
        context.capabilities,
        agentId,
        client,
        pendingClientMessageIds,
        resolvedServerId,
        userAttribution,
      ],
    );

    const renderWithFileLinks = useCallback(
      (children: ReactNode) => (
        <AssistantFileLinkResolverProvider
          client={client}
          serverId={resolvedServerId}
          workspace={workspace}
          workspaceRoot={workspaceRoot}
          onOpenWorkspaceFile={handleInlinePathPress}
          toast={toast}
        >
          {children}
        </AssistantFileLinkResolverProvider>
      ),
      [client, handleInlinePathPress, resolvedServerId, toast, workspace, workspaceRoot],
    );

    const renderAssistantMessageItem = useCallback(
      (layoutItem: StreamLayoutItem, item: Extract<StreamItem, { kind: "assistant_message" }>) => {
        return renderWithFileLinks(
          <ChatFindExpansion messageId={getStreamItemMessageId(item)}>
            {(renderFullContent) => (
              <AssistantMessage
                renderFullContent={renderFullContent}
                occurrenceKey={createAssistantImageOccurrenceKey({ agentId, itemId: item.id })}
                message={item.text}
                timestamp={item.timestamp.getTime()}
                workspaceRoot={workspaceRoot}
                serverId={resolvedServerId}
                client={client}
                spacing={layoutItem.assistantSpacing}
                phase={layoutItem.phase}
              />
            )}
          </ChatFindExpansion>,
        );
      },
      [agentId, client, renderWithFileLinks, resolvedServerId, workspaceRoot],
    );

    const renderSingleToolCallItem = useCallback(
      (
        item: Extract<StreamItem, { kind: "tool_call" }>,
        isLastInSequence: boolean,
        options: { maxDetailHeight?: number; standalone?: boolean } = {},
      ) => {
        const { payload } = item;

        if (payload.source === "agent") {
          const data = payload.data;

          if (
            data.name === "speak" &&
            data.detail.type === "unknown" &&
            typeof data.detail.input === "string" &&
            data.detail.input.trim()
          ) {
            return (
              <SpeakMessage message={data.detail.input} timestamp={item.timestamp.getTime()} />
            );
          }

          return (
            <ToolCallSlot
              itemId={item.id}
              agentId={agentId}
              itemTimestampMs={item.timestamp.getTime()}
              onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
              toolName={data.name}
              mcp={data.mcp}
              error={data.error}
              status={data.status}
              detail={data.detail}
              cwd={context.cwd}
              serverId={resolvedServerId}
              metadata={data.metadata}
              isLastInSequence={isLastInSequence}
              onOpenFilePath={handleToolCallOpenFile}
              standalone={options.standalone}
              maxDetailHeight={options.maxDetailHeight}
            />
          );
        }

        const data = payload.data;
        return (
          <ToolCallSlot
            itemId={item.id}
            agentId={agentId}
            itemTimestampMs={item.timestamp.getTime()}
            onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
            toolName={data.toolName}
            args={data.arguments}
            result={data.result}
            status={data.status}
            isLastInSequence={isLastInSequence}
            onOpenFilePath={handleToolCallOpenFile}
            standalone={options.standalone}
            maxDetailHeight={options.maxDetailHeight}
          />
        );
      },
      [agentId, context.cwd, resolvedServerId, setInlineDetailsExpanded, handleToolCallOpenFile],
    );

    // Read through a stable event so live group updates do not change the renderer identity
    // every tick; history hosts whose group changed are revised through `historyRowRevision`.
    const getToolCallGroup = useStableEvent((hostId: string) =>
      presentation.groupsByHostId.get(hostId),
    );
    const renderToolCallItem = useCallback(
      (
        layoutItem: StreamLayoutItem,
        item: Extract<StreamItem, { kind: "tool_call" | "thought" }>,
      ) => {
        const group = getToolCallGroup(item.id);
        // Standalone non-groupable tool calls (`plan`, `speak`) keep their dedicated renderers in `renderSingleToolCallItem`.
        if (
          !group &&
          item.kind === "tool_call" &&
          !isGroupableToolCall(item, autoExpandReasoning)
        ) {
          return renderSingleToolCallItem(item, layoutItem.isLastInToolSequence);
        }
        const expanded = group ? expandedToolCallGroups.has(group.run.id) : false;
        return (
          <ToolCallRunRow
            item={item}
            group={group}
            isGroupExpanded={expanded}
            isLastInSequence={layoutItem.isLastInToolSequence}
            cwd={context.cwd}
            serverId={resolvedServerId}
            autoExpandReasoning={autoExpandReasoning}
            onGroupExpandedChange={setToolCallGroupExpanded}
            onOpenFilePath={handleToolCallOpenFile}
            onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
          >
            {group && expanded
              ? group.run.calls.map((call, index) => (
                  <React.Fragment key={call.id}>
                    {call.kind === "thought" ? (
                      // Reasoning is grouped only while Expand thinking is off, so an opened
                      // group shows each thought as a closed row like any other call.
                      <ThoughtSlot
                        itemId={call.id}
                        text={call.text}
                        status={call.status}
                        isLastInSequence={index === group.run.calls.length - 1}
                        defaultExpanded={false}
                        maxDetailHeight={TOOL_CALL_RUN_DETAIL_MAX_HEIGHT}
                        standalone={false}
                        onInlineDetailsExpandedChangeByItemId={setInlineDetailsExpanded}
                      />
                    ) : (
                      renderSingleToolCallItem(call, index === group.run.calls.length - 1, {
                        maxDetailHeight: TOOL_CALL_RUN_DETAIL_MAX_HEIGHT,
                        standalone: false,
                      })
                    )}
                  </React.Fragment>
                ))
              : null}
          </ToolCallRunRow>
        );
      },
      [
        autoExpandReasoning,
        context.cwd,
        expandedToolCallGroups,
        getToolCallGroup,
        handleToolCallOpenFile,
        renderSingleToolCallItem,
        resolvedServerId,
        setInlineDetailsExpanded,
        setToolCallGroupExpanded,
      ],
    );

    const renderStreamItemContent = useCallback(
      (item: StreamItem, layoutItem: StreamLayoutItem) => {
        switch (item.kind) {
          case "user_message":
            return renderUserMessageItem(layoutItem, item);

          case "assistant_message":
            return renderAssistantMessageItem(layoutItem, item);

          case "thought":
            return renderToolCallItem(layoutItem, item);

          case "tool_call":
            return renderToolCallItem(layoutItem, item);

          case "turn_summary":
            return <TurnSummaryLine item={item} onExpandedChange={setTurnExpanded} />;

          case "notification":
            return <Notification level={item.level} message={item.message} />;

          case "todo_list":
            return <TodoListCard items={item.items} activity={item.activity} />;

          case "compaction":
            return (
              <CompactionMarker
                status={item.status}
                trigger={item.trigger}
                preTokens={item.preTokens}
              />
            );

          case "provider_switch":
            return (
              <ProviderSwitchMarker
                serverId={resolvedServerId}
                fromProvider={item.fromProvider}
                toProvider={item.toProvider}
                fromModel={item.fromModel}
                toModel={item.toModel}
                context={item.context}
              />
            );

          case "plugin":
            return renderWithFileLinks(
              <PluginTimelineItemView
                agentId={agentId}
                workspaceId={workspaceId}
                item={item}
                serverId={resolvedServerId}
              />,
            );

          default:
            return null;
        }
      },
      [
        agentId,
        renderUserMessageItem,
        renderAssistantMessageItem,
        renderToolCallItem,
        renderWithFileLinks,
        setTurnExpanded,
        resolvedServerId,
        workspaceId,
      ],
    );

    const bottomTurnFooterHost = streamLayout.auxiliaryTurnFooter;

    const renderStreamItem = useCallback<RenderStreamItem>(
      (item, layoutItem) => {
        const content = renderStreamItemContent(item, layoutItem);
        return renderStreamItemWithTurnFooter({
          content,
          layoutItem,
          turnIndent: getTurnIndent(layoutItem),
          strategy: streamRenderStrategy,
          supportsTimelineCursor: supportsAgentForkContextCursor,
          onForkAssistantTurn: readOnly ? undefined : handleForkAssistantTurn,
        });
      },
      [
        getTurnIndent,
        handleForkAssistantTurn,
        readOnly,
        renderStreamItemContent,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
      ],
    );

    const pendingPermissionsNode = usePendingPermissionsNode({
      agentId,
      resolvedServerId,
      pendingPermissionItems,
      client,
    });
    const turnFooterNode = useMemo(
      () =>
        isTurnActive || bottomTurnFooterHost ? (
          <TurnFooter
            isRunning={isTurnActive}
            inFlightTurnStartedAt={baseRenderModel.turnTiming.runningStartedAt}
            host={bottomTurnFooterHost}
            strategy={streamRenderStrategy}
            supportsTimelineCursor={supportsAgentForkContextCursor}
            onForkAssistantTurn={readOnly ? undefined : handleForkAssistantTurn}
            onForkInFlightTurn={readOnly ? undefined : handleForkInFlightTurn}
          />
        ) : null,
      [
        handleForkAssistantTurn,
        handleForkInFlightTurn,
        readOnly,
        isTurnActive,
        baseRenderModel.turnTiming.runningStartedAt,
        bottomTurnFooterHost,
        streamRenderStrategy,
        supportsAgentForkContextCursor,
      ],
    );
    const renderModel = useMemo<AgentStreamRenderModel>(() => {
      return {
        ...baseRenderModel,
        boundary: baseRenderModel.boundary,
        auxiliary: {
          pendingPermissions: pendingPermissionsNode,
          turnFooter: turnFooterNode,
        },
      };
    }, [baseRenderModel, pendingPermissionsNode, turnFooterNode]);

    const emptyStateStyle = useMemo(() => [stylesheet.emptyState, stylesheet.contentWrapper], []);
    const scrollToBottomOffset = resolveBottomOverlayControlOffset(bottomOverlayControlClearance);
    const listEmptyComponent = useMemo(
      () =>
        renderListEmptyComponent({
          renderModel,
          emptyStateStyle,
          emptyText: t("agentStream.empty"),
        }),
      [renderModel, emptyStateStyle, t],
    );

    const { boundary, auxiliary } = renderModel;

    const layoutHistoryItemById = useMemo(() => {
      const itemById = new Map<string, StreamLayoutItem>();
      for (const item of streamLayout.history) {
        itemById.set(item.item.id, item);
      }
      return itemById;
    }, [streamLayout.history]);

    const layoutLiveHeadItemById = useMemo(() => {
      const itemById = new Map<string, StreamLayoutItem>();
      for (const item of streamLayout.liveHead) {
        itemById.set(item.item.id, item);
      }
      return itemById;
    }, [streamLayout.liveHead]);

    const handleReadingPositionChange = useStableEvent((rowId: string | null) => {
      const row =
        rowId === null
          ? undefined
          : (layoutHistoryItemById.get(rowId) ?? layoutLiveHeadItemById.get(rowId));
      chatOutline.reportReadingPosition(row?.item.timelineCursor?.seq ?? null);
    });

    const renderHistoryRow = useCallback(
      (item: StreamItem) =>
        renderStreamRow({
          item,
          layoutItemById: layoutHistoryItemById,
          renderStreamItem,
          viewportRef,
        }),
      [layoutHistoryItemById, renderStreamItem],
    );

    const renderHistoryVirtualizedRow = useCallback<
      StreamSegmentRenderers["renderHistoryVirtualizedRow"]
    >((item) => renderHistoryRow(item), [renderHistoryRow]);
    const renderHistoryMountedRow = useCallback<StreamSegmentRenderers["renderHistoryMountedRow"]>(
      (item) => renderHistoryRow(item),
      [renderHistoryRow],
    );
    // useStableEvent keeps the function reference stable across flushes.
    // layoutLiveHeadItemById and renderStreamItem are read from the ref at call time,
    // so the live-head render always uses the latest layout without causing renderers
    // to be a new object on every text-chunk flush.
    const renderLiveHeadRow: StreamSegmentRenderers["renderLiveHeadRow"] = useStableEvent(
      (item: StreamItem) =>
        renderStreamRow({
          item,
          layoutItemById: layoutLiveHeadItemById,
          renderStreamItem,
          viewportRef,
        }),
    );
    const insideChatFooter = useInsidePluginChatFooter();
    const hasChatFooterItems = useInstalledPlugins().some(
      (plugin) => plugin.serverId === resolvedServerId && plugin.chatFooterItems.length > 0,
    );
    const pluginFooters = useMemo(
      () =>
        !readOnly && !insideChatFooter && hasChatFooterItems ? (
          <PluginChatFooterItems
            agentId={agentId}
            workspaceId={workspaceId}
            serverId={resolvedServerId}
          />
        ) : null,
      [readOnly, insideChatFooter, hasChatFooterItems, agentId, workspaceId, resolvedServerId],
    );
    const renderLiveAuxiliary = useCallback<StreamSegmentRenderers["renderLiveAuxiliary"]>(
      () =>
        renderLiveAuxiliaryNode({
          pendingPermissions: auxiliary.pendingPermissions,
          turnFooter: auxiliary.turnFooter,
        }),
      [auxiliary.pendingPermissions, auxiliary.turnFooter],
    );
    // Padding under the content, not a footer row: an idle chat then has no footer to lay out.
    const bottomOverlayInset = resolveBottomOverlayTailInset({
      requiredTailClearance: bottomOverlayTailClearance,
      existingTailSpacing:
        auxiliary.turnFooter && !auxiliary.pendingPermissions ? TURN_FOOTER_BOTTOM_SPACING : 0,
    });

    const renderers = useMemo<StreamSegmentRenderers>(
      () => ({
        renderHistoryVirtualizedRow,
        renderHistoryMountedRow,
        renderLiveHeadRow,
        renderLiveAuxiliary,
      }),
      [
        renderHistoryVirtualizedRow,
        renderHistoryMountedRow,
        renderLiveHeadRow,
        renderLiveAuxiliary,
      ],
    );

    const streamScrollEnabled =
      !streamRenderStrategy.shouldDisableParentScrollOnInlineDetailsExpansion() ||
      expandedInlineToolCallIds.size === 0;
    const { nestedItemIds } = presentation.turns;
    const historyRowRevision = useMemo(
      () => ({
        contentById: {
          has: (id: string) => presentation.historyGroupUpdatesByHostId.has(id),
        },
        displayStateById: {
          // An opened lone call also marks its future group open; that row stays unrevised
          // until a group actually forms there.
          has: (id: string) =>
            (expandedToolCallGroups.has(id) && getToolCallGroup(id) !== undefined) ||
            nestedItemIds.has(id),
        },
        globalDisplayState: isMobile,
      }),
      [
        expandedToolCallGroups,
        getToolCallGroup,
        isMobile,
        nestedItemIds,
        presentation.historyGroupUpdatesByHostId,
      ],
    );

    const findItems = useMemo(
      () => [...effectiveStreamItems, ...(effectiveStreamHead ?? [])],
      [effectiveStreamItems, effectiveStreamHead],
    );
    return (
      <PluginMarkdownSurface
        serverId={resolvedServerId}
        {...codeBlockPlace({ agentId, context, workspace, readOnly })}
      >
        <ChatFind
          agentId={agentId}
          serverId={resolvedServerId}
          epoch={timelineEpoch}
          rewindSeq={timelineRewindSeq}
          items={findItems}
          viewportRef={viewportRef}
          revealLoadedMessage={revealLoadedMessage}
          visibleMessageIds={mountedMessageIds}
        >
          <ToolCallSheetProvider>
            <AssistantSelectionCopySurface style={stylesheet.container}>
              <MessageOuterSpacingProvider disableOuterSpacing>
                <ToolCallExpansionContext.Provider value={toolCallExpansion}>
                  <UserMessageExpansionContext.Provider value={userMessageExpansion}>
                    {streamRenderStrategy.render({
                      readingRowReplacements: presentation.readingRowReplacements,
                      agentId,
                      segments: renderModel.segments,
                      historyRowRevision,
                      liveHeadRowRevision: expandedToolCallGroups,
                      boundary,
                      renderers,
                      listEmptyComponent,
                      pluginFooters,
                      viewportRef,
                      routeBottomAnchorRequest,
                      isAuthoritativeHistoryReady,
                      isInitialHistoryLoading,
                      revealInitialHistory,
                      suppressInitialHide,
                      onInitialHistoryVisibilityChange,
                      onNearBottomChange: nearBottom.set,
                      onReadingPositionChange: handleReadingPositionChange,
                      onNearHistoryStart: loadOlder,
                      isLoadingOlderHistory: isLoadingOlder,
                      hasOlderHistory: hasOlder,
                      isLocalHistoryReveal: hasLocalHistory,
                      canAutoLoadOlderHistory,
                      olderHistoryProgressKey: progressKey,
                      scrollEnabled: streamScrollEnabled,
                      listStyle: stylesheet.list,
                      baseListContentContainerStyle: isMobile
                        ? stylesheet.listContentContainerCompact
                        : stylesheet.listContentContainerWide,
                      forwardListContentContainerStyle: stylesheet.forwardListContentContainer,
                      contentMaxWidth,
                      outlineInset,
                      bottomOverlayInset,
                    })}
                  </UserMessageExpansionContext.Provider>
                </ToolCallExpansionContext.Provider>
              </MessageOuterSpacingProvider>
              {outlineInset > 0 && chatOutline.prompts.length >= 2 ? (
                <ChatOutlineRail
                  prompts={chatOutline.prompts}
                  activePrompt={chatOutline.activePrompt}
                  onJumpToPrompt={chatOutline.jumpToPrompt}
                />
              ) : null}
              <ScrollToBottomButton
                nearBottom={nearBottom}
                isTimelineDetached={isTimelineDetached}
                bottomOffset={scrollToBottomOffset}
                onPress={scrollToBottom}
              />
            </AssistantSelectionCopySurface>
          </ToolCallSheetProvider>
        </ChatFind>
      </PluginMarkdownSurface>
    );
  },
);

function agentCapabilityFlagsEqual(
  left: AgentCapabilityFlags | undefined,
  right: AgentCapabilityFlags | undefined,
): boolean {
  return AGENT_CAPABILITY_FLAG_KEYS.every((key) => left?.[key] === right?.[key]);
}

function collectAgentProjectPlacementDiffs(
  left: AgentScreenAgent["projectPlacement"],
  right: AgentScreenAgent["projectPlacement"],
): string[] {
  const reasons: string[] = [];
  if (left?.checkout?.cwd !== right?.checkout?.cwd) {
    reasons.push("agent.projectPlacement.checkout.cwd");
  }
  if (left?.checkout?.isGit !== right?.checkout?.isGit) {
    reasons.push("agent.projectPlacement.checkout.isGit");
  }
  if (left?.projectName !== right?.projectName) {
    reasons.push("agent.projectPlacement.projectName");
  }
  if (left?.projectKey !== right?.projectKey) {
    reasons.push("agent.projectPlacement.projectKey");
  }
  return reasons;
}

function collectAgentSetupDiffs(left: AgentScreenAgent, right: AgentScreenAgent): string[] {
  const reasons: string[] = [];
  if (left.provider !== right.provider) reasons.push("agent.provider");
  if (left.currentModeId !== right.currentModeId) reasons.push("agent.currentModeId");
  if (left.model !== right.model) reasons.push("agent.model");
  if (left.thinkingOptionId !== right.thinkingOptionId) {
    reasons.push("agent.thinkingOptionId");
  }
  if (left.runtimeInfo?.modeId !== right.runtimeInfo?.modeId) {
    reasons.push("agent.runtimeInfo.modeId");
  }
  if (left.runtimeInfo?.model !== right.runtimeInfo?.model) {
    reasons.push("agent.runtimeInfo.model");
  }
  if (left.runtimeInfo?.thinkingOptionId !== right.runtimeInfo?.thinkingOptionId) {
    reasons.push("agent.runtimeInfo.thinkingOptionId");
  }
  if (left.options !== right.options) reasons.push("agent.options");
  if (left.controls !== right.controls) reasons.push("agent.controls");
  return reasons;
}

function collectAgentScreenAgentDiffs(left: AgentScreenAgent, right: AgentScreenAgent): string[] {
  const reasons: string[] = [];
  if (left.serverId !== right.serverId) reasons.push("agent.serverId");
  if (left.id !== right.id) reasons.push("agent.id");
  if (left.workspaceId !== right.workspaceId) reasons.push("agent.workspaceId");
  if (left.status !== right.status) reasons.push("agent.status");
  if (left.cwd !== right.cwd) reasons.push("agent.cwd");
  if (!agentCapabilityFlagsEqual(left.capabilities, right.capabilities)) {
    reasons.push("agent.capabilities");
  }
  if (left.lastError !== right.lastError) reasons.push("agent.lastError");
  reasons.push(...collectAgentSetupDiffs(left, right));
  reasons.push(...collectAgentProjectPlacementDiffs(left.projectPlacement, right.projectPlacement));
  return reasons;
}

function bottomAnchorRouteRequestsEqual(
  left: BottomAnchorRouteRequest | null | undefined,
  right: BottomAnchorRouteRequest | null | undefined,
): boolean {
  return (
    left?.agentId === right?.agentId &&
    left?.reason === right?.reason &&
    left?.requestKey === right?.requestKey
  );
}

function historyPaginationPropsEqual(
  left: AgentStreamViewProps["historyPagination"],
  right: AgentStreamViewProps["historyPagination"],
): boolean {
  return (
    left?.hasOlder === right?.hasOlder &&
    left?.isLoadingOlder === right?.isLoadingOlder &&
    left?.progressKey === right?.progressKey &&
    left?.onLoadOlder === right?.onLoadOlder
  );
}

const STREAM_VIEW_SHALLOW_PROPS = [
  "agentId",
  "serverId",
  "workspace",
  "streamItems",
  "streamHead",
  "pendingPermissions",
  "pendingMessageSubmissions",
  "turnPresentation",
  "isAuthoritativeHistoryReady",
  "isInitialHistoryLoading",
  "revealInitialHistory",
  "suppressInitialHide",
  "onInitialHistoryVisibilityChange",
  "bottomOverlayTailClearance",
  "bottomOverlayControlClearance",
  "toast",
  "onOpenWorkspaceFile",
  "onOpenWorkspaceDirectory",
  "readOnly",
] as const satisfies ReadonlyArray<keyof AgentStreamViewProps>;

function agentStreamViewPropsEqual(
  left: AgentStreamViewProps,
  right: AgentStreamViewProps,
): boolean {
  const reasons: string[] = [];
  for (const prop of STREAM_VIEW_SHALLOW_PROPS) {
    if (left[prop] !== right[prop]) {
      reasons.push(prop);
    }
  }
  reasons.push(...collectAgentScreenAgentDiffs(left.context, right.context));
  if (
    !bottomAnchorRouteRequestsEqual(left.routeBottomAnchorRequest, right.routeBottomAnchorRequest)
  ) {
    reasons.push("routeBottomAnchorRequest");
  }
  if (!historyPaginationPropsEqual(left.historyPagination, right.historyPagination)) {
    reasons.push("historyPagination");
  }
  recordRenderProfileReasons(`AgentStreamView:${right.agentId}`, reasons);
  return reasons.length === 0;
}

export const AgentStreamView = memo(AgentStreamViewComponent, agentStreamViewPropsEqual);
AgentStreamView.displayName = "AgentStreamView";

interface ToolCallSlotProps extends Omit<
  ComponentProps<typeof ToolCall>,
  "onInlineDetailsExpandedChange"
> {
  itemId: string;
  agentId?: string;
  itemTimestampMs?: number;
  onInlineDetailsExpandedChangeByItemId: (itemId: string, expanded: boolean) => void;
}

interface ThoughtSlotProps {
  itemId: string;
  onInlineDetailsExpandedChangeByItemId: (itemId: string, expanded: boolean) => void;
  text: string;
  status: Extract<StreamItem, { kind: "thought" }>["status"];
  isLastInSequence: boolean;
  defaultExpanded: boolean;
  standalone?: boolean;
  maxDetailHeight?: number;
}

// Reasoning text is paced the same way assistant text is; see @/hooks/use-revealed-text.
function ThoughtSlot({
  itemId,
  onInlineDetailsExpandedChangeByItemId,
  text,
  status,
  isLastInSequence,
  defaultExpanded,
  standalone,
  maxDetailHeight,
}: ThoughtSlotProps) {
  const revealedText = useRevealedText(text, status === "ready" ? "complete" : "streaming");
  return (
    <ToolCallSlot
      itemId={itemId}
      onInlineDetailsExpandedChangeByItemId={onInlineDetailsExpandedChangeByItemId}
      toolName="thinking"
      args={revealedText.trimEnd()}
      status={status === "ready" ? "completed" : "executing"}
      isLastInSequence={isLastInSequence}
      defaultExpanded={defaultExpanded}
      standalone={standalone}
      maxDetailHeight={maxDetailHeight}
      forceInline={defaultExpanded}
    />
  );
}

function ToolCallSlot({
  itemId,
  agentId,
  itemTimestampMs,
  onInlineDetailsExpandedChangeByItemId,
  ...rest
}: ToolCallSlotProps) {
  const handleExpandedChange = useCallback(
    (expanded: boolean) => onInlineDetailsExpandedChangeByItemId(itemId, expanded),
    [onInlineDetailsExpandedChangeByItemId, itemId],
  );
  const occurrenceContext = useMemo(
    () => ({
      occurrenceKey: agentId ? createAssistantImageOccurrenceKey({ agentId, itemId }) : undefined,
      itemTimestampMs,
    }),
    [agentId, itemId, itemTimestampMs],
  );
  return (
    <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
      <ToolCall {...rest} itemId={itemId} onInlineDetailsExpandedChange={handleExpandedChange} />
    </MarkdownOccurrenceContext.Provider>
  );
}

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedCheckIcon = withUnistyles(Check);
const ThemedXIcon = withUnistyles(X);
const ThemedMessageSquareIcon = withUnistyles(MessageSquare);

const primaryColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});
const mutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

const pressableStyle = ({
  pressed,
  hovered = false,
}: PressableStateCallbackType & { hovered?: boolean }) => [
  permissionStyles.optionButton,
  hovered ? permissionStyles.optionButtonHovered : null,
  pressed ? permissionStyles.optionButtonPressed : null,
];

interface PermissionActionButtonProps<Action extends { label: string }> {
  action: Action;
  isRespondingAction?: boolean;
  isResponding: boolean;
  isPrimary?: boolean;
  Icon: typeof ThemedCheckIcon;
  testID: string;
  onPress: (action: Action) => void;
}

function PermissionActionButton<Action extends { label: string }>({
  action,
  isRespondingAction,
  isResponding,
  isPrimary,
  Icon,
  testID,
  onPress,
}: PermissionActionButtonProps<Action>) {
  const handlePress = useCallback(() => onPress(action), [onPress, action]);
  const optionTextStyle = isPrimary
    ? [permissionStyles.optionText, permissionStyles.optionTextPrimary]
    : permissionStyles.optionText;
  const colorMapping = isPrimary ? primaryColorMapping : mutedColorMapping;
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      style={pressableStyle}
      onPress={handlePress}
      disabled={isResponding}
    >
      {isRespondingAction ? (
        <ThemedLoadingSpinner size="small" uniProps={colorMapping} />
      ) : (
        <View style={permissionStyles.optionContent}>
          <View style={permissionStyles.optionIcon}>
            <Icon size={14} uniProps={colorMapping} />
          </View>
          <Text style={optionTextStyle}>{action.label}</Text>
        </View>
      )}
    </Pressable>
  );
}

function usePendingPermissionsNode({
  agentId,
  resolvedServerId,
  pendingPermissionItems,
  client,
}: {
  agentId: string;
  resolvedServerId: string;
  pendingPermissionItems: PendingPermission[];
  client: DaemonClient | null;
}): ReactNode {
  // COMPAT(planReview): added after v0.18.1, remove when the supported daemon floor advertises planReview.
  const supportsPlanReview = useSessionStore(
    (state) => state.sessions[resolvedServerId]?.serverInfo?.features?.planReview === true,
  );

  const permissionScope = JSON.stringify([resolvedServerId, agentId]);
  const [selectedPlanReview, setSelectedPlanReview] = useState<{
    scope: string;
    permission: PendingPermission;
  } | null>(null);
  const planReview =
    selectedPlanReview?.scope === permissionScope ? selectedPlanReview.permission : null;
  useEffect(() => {
    setSelectedPlanReview((current) => (current?.scope === permissionScope ? current : null));
  }, [permissionScope]);
  const openPlanReview = useCallback(
    (permission: PendingPermission) =>
      setSelectedPlanReview({ scope: permissionScope, permission }),
    [permissionScope],
  );
  const closePlanReview = useCallback(() => {
    setSelectedPlanReview((current) => (current === selectedPlanReview ? null : current));
  }, [selectedPlanReview]);

  // A selected review keeps its card mounted if the host resolves the permission first.
  return useMemo(
    () =>
      pendingPermissionItems.length > 0 || planReview ? (
        <PendingPermissionCards
          key={permissionScope}
          permissions={pendingPermissionItems}
          client={client}
          supportsPlanReview={supportsPlanReview}
          review={planReview}
          onOpenReview={openPlanReview}
          onCloseReview={closePlanReview}
        />
      ) : null,
    [
      client,
      closePlanReview,
      openPlanReview,
      pendingPermissionItems,
      permissionScope,
      planReview,
      supportsPlanReview,
    ],
  );
}

function PendingPermissionCards({
  permissions,
  client,
  supportsPlanReview,
  review,
  onOpenReview,
  onCloseReview,
}: {
  permissions: PendingPermission[];
  client: DaemonClient | null;
  supportsPlanReview: boolean;
  review: PendingPermission | null;
  onOpenReview: (permission: PendingPermission) => void;
  onCloseReview: () => void;
}) {
  const activeReview = review && permissions.some((permission) => permission.key === review.key);
  // Keep the draft available if the host consumes or replaces the proposal before replying.
  const visiblePermissions = review && !activeReview ? [...permissions, review] : permissions;
  return (
    <View style={stylesheet.permissionsContainer}>
      {visiblePermissions.map((permission) => (
        <PermissionRequestCard
          key={permission.key}
          permission={permission}
          client={client}
          onOpenPlanReview={supportsPlanReview && !review ? onOpenReview : undefined}
          isPlanReviewOpen={review?.key === permission.key}
          canSubmitPlanReview={supportsPlanReview && Boolean(activeReview)}
          onClosePlanReview={onCloseReview}
        />
      ))}
    </View>
  );
}

function PlanFeedbackButton({
  permission,
  planMarkdown,
  isResponding,
  onOpenPlanReview,
}: {
  permission: PendingPermission;
  planMarkdown: string | undefined;
  isResponding: boolean;
  onOpenPlanReview?: (permission: PendingPermission) => void;
}) {
  const { t } = useTranslation();
  const { request } = permission;
  const openFeedback = useCallback(
    () => onOpenPlanReview?.(permission),
    [onOpenPlanReview, permission],
  );
  const feedbackAction = useMemo(() => ({ label: t("agentStream.permission.addFeedback") }), [t]);
  if (
    !onOpenPlanReview ||
    request.kind !== "plan" ||
    !planMarkdown?.trim() ||
    (request.provider !== "codex" && request.provider !== "claude")
  ) {
    return null;
  }
  return (
    <PermissionActionButton
      action={feedbackAction}
      isResponding={isResponding}
      Icon={ThemedMessageSquareIcon}
      testID="plan-add-feedback"
      onPress={openFeedback}
    />
  );
}

function PermissionRequestCard({
  permission,
  client,
  onOpenPlanReview,
  isPlanReviewOpen,
  canSubmitPlanReview,
  onClosePlanReview,
}: {
  permission: PendingPermission;
  client: DaemonClient | null;
  onOpenPlanReview?: (permission: PendingPermission) => void;
  isPlanReviewOpen: boolean;
  canSubmitPlanReview: boolean;
  onClosePlanReview: () => void;
}) {
  const { t } = useTranslation();
  const isMobile = useIsCompactFormFactor();
  const [planReviewDraft, setPlanReviewDraft] = useState("");
  const finishPlanReview = useCallback(() => {
    setPlanReviewDraft("");
    onClosePlanReview();
  }, [onClosePlanReview]);

  const { request } = permission;
  const isPlanRequest = request.kind === "plan";
  const title = isPlanRequest
    ? t("agentStream.permission.plan")
    : (permissionRequestTitle(request) ?? t("agentStream.permission.required"));
  const description = request.description ?? "";
  const resolvedToolCallDetail = useMemo(
    () =>
      request.detail ?? {
        type: "unknown" as const,
        input: request.input ?? null,
        output: null,
      },
    [request.detail, request.input],
  );
  const resolvedActions = useMemo((): AgentPermissionAction[] => {
    if (request.kind === "question") {
      return [];
    }
    if (Array.isArray(request.actions) && request.actions.length > 0) {
      return request.actions;
    }
    return [
      {
        id: "reject",
        label: t("agentStream.permission.deny"),
        behavior: "deny",
        variant: "danger",
        intent: "dismiss",
      },
      {
        id: "accept",
        label: isPlanRequest
          ? t("agentStream.permission.implement")
          : t("agentStream.permission.accept"),
        behavior: "allow",
        variant: "primary",
      },
    ];
  }, [isPlanRequest, request, t]);

  const planMarkdown = useMemo(() => {
    if (!request) {
      return undefined;
    }
    const planFromMetadata =
      typeof request.metadata?.planText === "string" ? request.metadata.planText : undefined;
    if (planFromMetadata) {
      return planFromMetadata;
    }
    const candidate = request.input?.["plan"];
    if (typeof candidate === "string") {
      return candidate;
    }
    return undefined;
  }, [request]);

  const permissionMutation = useMutation({
    mutationFn: async (input: {
      agentId: string;
      requestId: string;
      response: AgentPermissionResponse;
    }) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      return client.respondToPermissionAndWait(
        input.agentId,
        input.requestId,
        input.response,
        15000,
      );
    },
  });
  const {
    reset: resetPermissionMutation,
    mutateAsync: respondToPermission,
    isPending: isResponding,
  } = permissionMutation;

  const [respondingActionId, setRespondingActionId] = useState<string | null>(null);

  useEffect(() => {
    resetPermissionMutation();
    setRespondingActionId(null);
  }, [permission.request.id, resetPermissionMutation]);
  const submitResponse = useCallback(
    (response: AgentPermissionResponse) =>
      respondToPermission({
        agentId: permission.agentId,
        requestId: permission.request.id,
        response,
      }),
    [permission.agentId, permission.request.id, respondToPermission],
  );
  const handleResponse = useCallback(
    (response: AgentPermissionResponse) => {
      void submitResponse(response).catch((error) => {
        console.error("[PermissionRequestCard] Failed to respond to permission:", error);
      });
    },
    [submitResponse],
  );
  const implementAction = resolvedActions.find(
    (action) =>
      action.behavior === "allow" &&
      (action.intent === "implement" || action.id === "implement" || action.id === "accept"),
  );
  const implementPlan = useCallback(async () => {
    if (implementAction) {
      await submitResponse({ behavior: "allow", selectedActionId: implementAction.id });
    }
  }, [implementAction, submitResponse]);
  const handleActionPress = useCallback(
    (action: AgentPermissionAction) => {
      setRespondingActionId(action.id);
      if (action.behavior === "allow") {
        handleResponse({
          behavior: "allow",
          selectedActionId: action.id,
        });
        return;
      }
      handleResponse({
        behavior: "deny",
        selectedActionId: action.id,
        message: "Denied by user",
      });
    },
    [handleResponse],
  );

  const optionsContainerStyle = useMemo(
    () => [
      permissionStyles.optionsContainer,
      !isMobile && permissionStyles.optionsContainerDesktop,
    ],
    [isMobile],
  );

  const occurrenceContext = useMemo(
    () => ({
      occurrenceKey: createAssistantImageOccurrenceKey({
        agentId: permission.agentId,
        itemId: `permission:${permission.request.id}`,
      }),
    }),
    [permission.agentId, permission.request.id],
  );

  if (request.kind === "question") {
    const responseFailed =
      permissionMutation.isError &&
      permissionMutation.variables?.agentId === permission.agentId &&
      permissionMutation.variables?.requestId === permission.request.id;
    const responseError = responseFailed ? t("message.question.responseFailed") : null;
    return (
      <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
        <QuestionFormCard
          permission={permission}
          onRespond={handleResponse}
          isResponding={isResponding}
          responseError={responseError}
        />
      </MarkdownOccurrenceContext.Provider>
    );
  }

  const permissionActions = (
    <>
      <Text testID="permission-request-question" style={permissionStyles.question}>
        {t("agentStream.permission.question")}
      </Text>

      <View style={optionsContainerStyle}>
        {resolvedActions.map((action) => {
          const isPrimary = action.variant === "primary";
          const isRespondingAction = respondingActionId === action.id;
          const Icon = action.behavior === "allow" ? ThemedCheckIcon : ThemedXIcon;
          let testID: string;
          if (action.behavior === "deny") testID = "permission-request-deny";
          else if (action.id === "accept" || action.id === "implement")
            testID = "permission-request-accept";
          else testID = `permission-request-action-${action.id}`;

          return (
            <PermissionActionButton
              key={action.id}
              action={action}
              isRespondingAction={isRespondingAction}
              isResponding={isResponding}
              isPrimary={isPrimary}
              Icon={Icon}
              testID={testID}
              onPress={handleActionPress}
            />
          );
        })}
        <PlanFeedbackButton
          permission={permission}
          planMarkdown={planMarkdown}
          isResponding={isResponding}
          onOpenPlanReview={onOpenPlanReview}
        />
      </View>
    </>
  );
  let footer = permissionActions;
  if (isPlanReviewOpen) {
    footer = (
      <PlanReviewForm
        permission={permission}
        client={client}
        isAwaitingReview={canSubmitPlanReview}
        isCompact={isMobile}
        draft={planReviewDraft}
        onChangeDraft={setPlanReviewDraft}
        onClose={onClosePlanReview}
        onSubmitSuccess={finishPlanReview}
        onImplement={implementAction ? implementPlan : undefined}
      />
    );
  }

  if (isPlanRequest && planMarkdown) {
    return (
      <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
        <PlanCard
          title={title}
          description={description}
          text={planMarkdown}
          outcome="pending"
          footer={footer}
          testID="permission-plan-card"
          disableOuterSpacing
        />
      </MarkdownOccurrenceContext.Provider>
    );
  }

  return (
    <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
      <View style={permissionStyles.container}>
        <Text style={permissionStyles.title}>{title}</Text>

        {description ? <Text style={permissionStyles.description}>{description}</Text> : null}

        {planMarkdown ? (
          <PlanCard
            title={t("agentStream.permission.proposedPlan")}
            text={planMarkdown}
            testID="permission-plan-card"
            disableOuterSpacing
          />
        ) : null}

        {!isPlanRequest ? (
          <ToolCallDetailsContent detail={resolvedToolCallDetail} maxHeight={200} />
        ) : null}

        {footer}
      </View>
    </MarkdownOccurrenceContext.Provider>
  );
}

const stylesheet = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  contentWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  listContentContainerCompact: {
    paddingVertical: 0,
    flexGrow: 1,
    paddingHorizontal: theme.spacing[3],
  },
  listContentContainerWide: {
    paddingVertical: 0,
    flexGrow: 1,
    paddingHorizontal: theme.spacing[4],
  },
  forwardListContentContainer: {
    paddingTop: theme.spacing[4],
    paddingBottom: theme.spacing[4],
  },
  list: {
    flex: 1,
  },
  streamItemWrapper: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    alignSelf: "center",
    paddingHorizontal: theme.spacing[2],
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[12],
  },
  permissionsContainer: {
    gap: theme.spacing[2],
  },
  listHeaderContent: {
    gap: theme.spacing[3],
  },
  syncingIndicator: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    paddingLeft: theme.spacing[2],
  },
  syncingIndicatorText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  emptyStateText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
  scrollToBottomContainer: {
    position: "absolute",
    left: 0,
    right: 0,
    alignItems: "center",
  },
  scrollToBottomButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: theme.colors.surface2,
    alignItems: "center",
    justifyContent: "center",
    ...theme.shadow.sm,
  },
  scrollToBottomIcon: {
    color: theme.colors.foreground,
  },
}));

const permissionStyles = StyleSheet.create((theme) => ({
  container: {
    marginVertical: theme.spacing[3],
    padding: theme.spacing[3],
    borderRadius: theme.spacing[2],
    borderWidth: 1,
    gap: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
  },
  title: {
    fontSize: theme.fontSize.base,
    lineHeight: 22,
    color: theme.colors.foreground,
  },
  description: {
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    color: theme.colors.foregroundMuted,
  },
  section: {
    gap: theme.spacing[2],
  },
  sectionTitle: {
    fontSize: theme.fontSize.sm,
  },
  question: {
    fontSize: theme.fontSize.base,
    marginTop: theme.spacing[1],
    marginBottom: theme.spacing[1],
    color: theme.colors.foregroundMuted,
  },
  optionsContainer: {
    gap: theme.spacing[2],
  },
  optionsContainerDesktop: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-start",
    alignItems: "center",
    width: "100%",
  },
  // Buttons sit in a wrapping row on desktop. Capping them at the row width lets a long
  // option label wrap inside its button instead of running past the card.
  optionButton: {
    maxWidth: "100%",
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    borderWidth: theme.borderWidth[1],
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.borderAccent,
  },
  optionButtonHovered: {
    backgroundColor: theme.colors.surface2,
  },
  optionButtonPressed: {
    opacity: 0.9,
  },
  optionContent: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // Keeps the icon at full size when the label beside it wraps.
  optionIcon: {
    flexShrink: 0,
  },
  optionText: {
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  optionTextPrimary: {
    color: theme.colors.foreground,
  },
}));

interface StreamItemWrapperProps {
  gapBelow: number;
  turnIndent: TurnIndent;
  children: ReactNode;
}

function StreamItemWrapper({ gapBelow, turnIndent, children }: StreamItemWrapperProps) {
  const wrapperStyle = useMemo(
    () => [
      stylesheet.streamItemWrapper,
      { marginBottom: turnIndent === "nested" || turnIndent === "openedHost" ? 0 : gapBelow },
    ],
    [gapBelow, turnIndent],
  );
  const gapStyle = useMemo(() => ({ paddingBottom: gapBelow }), [gapBelow]);
  switch (turnIndent) {
    case "none":
    case "openedHost":
      return (
        <View style={wrapperStyle}>
          {children}
          {turnIndent === "openedHost" ? <IndentRail style={gapStyle} /> : null}
        </View>
      );
    case "nested":
      return (
        <View style={wrapperStyle}>
          <IndentRail style={gapStyle}>{children}</IndentRail>
        </View>
      );
    case "lastNested":
      return (
        <View style={wrapperStyle}>
          <IndentRail>{children}</IndentRail>
        </View>
      );
  }
}
