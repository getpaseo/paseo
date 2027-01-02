import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useNativeSplashHold } from "@/native-splash";
import {
  AfterWorkspaceSwitch,
  loadingSwitchContent,
  SWITCH_ERROR_CONTENT,
  useSwitchDestination,
  useSwitchDestinationReport,
  type FirstContent,
} from "@/mobile-panels/switch-cover";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { LoadingState } from "@/components/ui/loading-state";
import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import type { TFunction } from "i18next";
import SquarePen from "lucide-react-native/icons/square-pen";
import React, {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet as RNStyleSheet, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { shallow, useShallow } from "zustand/shallow";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useAgentStreamTail } from "@/agent-stream/use-agent-stream-tail";
import { useMountedAgentTimeline } from "@/timeline/use-mounted-agent-timeline";
import {
  AgentStreamView,
  hasSynchronousInitialStreamPlacement,
  type AgentStreamViewHandle,
} from "@/agent-stream/view";
import { ChatColumnRailSurface, useChatColumnRailPadding } from "@/chat-rail";
import { ArchivedAgentCallout } from "@/components/archived-agent-callout";
import { ComposerDock } from "@/composer/dock";
import { WorkspaceFileDropZone } from "@/attachments/workspace-file-dnd";
import { FileDropZone } from "@/components/file-drop/file-drop-zone";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { RetainedChatContent } from "./retained-chat-content";
import { Composer } from "@/composer";
import type { ComposerInputMode } from "@/composer/input-mode";
import { AgentCommandsProvider, useHandOffDraftPrompt } from "@/agent-commands";
import {
  useComposerEditingSession,
  useComposerFullscreen,
  type ComposerEditingSession,
} from "@/composer/editing-session";
import {
  resolveComposerTrackControlClearance,
  resolveComposerTrackTailClearance,
} from "@/composer/pill-styles";
import { getActiveMessageSubmissions } from "@/composer/submission/model";
import {
  RewindCommandCenterRegistration,
  RewindComposerRestoreProvider,
  useIsRewinding,
} from "@/components/rewind";
import { useAgentDescriptor } from "@/agent-presentation";
import {
  useToastHost,
  type DismissToastById,
  type ToastApi,
  type ToastState,
} from "@/components/toast-host";
import type { WorkspaceComposerAttachment } from "@/attachments/types";
import { useWorkspaceAttachmentScopeKey } from "@/attachments/workspace-attachments-store";
import { COMPACT_CONTENT_WIDTH, useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { getFocusedEditor, hasFocusedTextInput, hasSoftwareKeyboard } from "@/keyboard";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { getFocusedOverlaySurface, useCurrentOverlayLayer } from "@/lib/overlay-root";
import { useAgentAttentionClear } from "@/hooks/use-agent-attention-clear";
import { useCommittedKeyGuard } from "@/hooks/use-committed-key-guard";
import { useLiveAgentInputDraft, type AgentInputDraft } from "@/composer/draft/input-draft";
import type { DraftInput } from "@/stores/draft-store";
import {
  type AgentScreenAgent,
  type AgentScreenContinuity,
  type AgentScreenMissingState,
  type AgentScreenViewState,
  useAgentScreenStateMachine,
  type AgentScreenReadySyncState,
} from "@/hooks/use-agent-screen-state-machine";
import { useArchiveAgent } from "@/hooks/use-archive-agent";
import { useWorkspaceArchiveUndoRestoringAgent } from "@/workspace/archive-undo";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useContainerWidthBelow } from "@/hooks/use-container-width";
import { useKeyedState } from "@/hooks/use-keyed-state";
import { reconcileMissingAgentStateWithPresentAgent } from "@/panels/agent-panel-load-state";
import { resolveHistoryPresentation } from "@/panels/history-presentation";
import { TimelineSyncStatus } from "@/timeline/sync-status";
import { usePaneContext, usePaneFocus, usePaneTarget } from "@/panels/pane-context";
import { useReturnToPaneTab } from "@/panels/use-return-to-pane-tab";
import type { DictationTarget } from "@/dictation";
import type { PaneHost } from "@/panels/panel-manifest";
import { useAgentFactsLine } from "@/panels/agent-facts-line";
import { PaneSubtitle } from "@/panels/pane-subtitle";
import { definePanel } from "@/panels/panel-registry";
import { RenderProfile } from "@/utils/render-profiler";
import { buildDraftPanelDescriptor } from "@/panels/draft-panel-descriptor";
import { HostRefusalAlert } from "@/hosts/host-refusal-alert";
import {
  type HostRuntimeConnectionStatus,
  useHostRuntimeClient,
  useHostRuntimeConnectionStatus,
  useHostRuntimeHelloRejection,
  useHostRuntimeIsConnected,
  useHostRuntimeLastError,
  useHosts,
} from "@/runtime/host-runtime";
import {
  deriveRouteBottomAnchorIntent,
  deriveRouteBottomAnchorRequest,
} from "@/screens/agent/agent-ready-screen-bottom-anchor";
import { WorkspaceDraftComposer } from "@/composer/draft/workspace-tab";
import { type DraftConversation, useDraftTimeline } from "@/composer/draft/timeline";
import { AgentTracks } from "@/panels/agent-tracks";
import { OverlayDismissalScope } from "@/components/ui/overlay-dismissal";
import { ParentAgentCallout, useParentAgentId } from "@/subagents/parent";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { buildDraftStoreKey, generateDraftId } from "@/stores/draft-keys";
import {
  selectAgentLoadingWait,
  selectAgentTimelineState,
  selectAgentTimelineTurnPresentation,
  type Agent,
  type SessionState,
  useSessionStore,
} from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { openWorkspaceExplorerDirectory } from "@/file-explorer/workspace-tree";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import type { WorkspaceRef } from "@/workspace/ref";
import { openWorkspaceChanges } from "@/workspace-tabs/open-supporting-view";
import { useSettings } from "@/hooks/use-settings";
import { useActionHandler } from "@/actions";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import type { Theme } from "@/styles/theme";
import type { PendingPermission } from "@/types/shared";
import type { StreamItem } from "@/types/stream";
import type { ViewedTimelineStatus, ViewedTimelineUiBridge } from "@/timeline/viewed-timeline-sync";
import { getInitDeferred, getInitKey } from "@/utils/agent-initialization";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { watchdog } from "@/watchdog";
import { applyLegacyDaemonWorkspaceOwnership } from "@/workspace/legacy-daemon-workspaces";
import type { WorkspaceFileOpenRequest } from "@/workspace/file-open";
import { buildDraftAgentSetup, type ClientSlashCommand } from "@/client-slash-commands";

interface ChatAgentStateShape {
  serverId: string | null;
  id: string | null;
  provider?: Agent["provider"];
  status: Agent["status"] | null;
  cwd: string | null;
  workspaceId?: string;
  capabilities?: Agent["capabilities"];
  currentModeId?: Agent["currentModeId"];
  model?: Agent["model"];
  thinkingOptionId?: Agent["thinkingOptionId"];
  runtimeInfo?: Agent["runtimeInfo"];
  options?: Agent["options"];
  controls?: Agent["controls"];
  lastError?: Agent["lastError"] | null;
}

interface ChatAgentSelectedState extends ChatAgentStateShape {
  archivedAt: Date | null;
  requiresAttention: boolean;
  attentionReason: Agent["attentionReason"] | null;
}

function resolveChatAgentFromSession(
  state: ReturnType<typeof useSessionStore.getState>,
  serverId: string,
  agentId: string | undefined,
): Agent | null {
  if (!agentId) return null;
  const session = state.sessions[serverId];
  return session?.agents?.get(agentId) ?? session?.agentDetails?.get(agentId) ?? null;
}

function readViewedTimelineError(input: {
  agentId: string | undefined;
  status: ViewedTimelineStatus;
  sync: ViewedTimelineUiBridge | null;
}): string | null {
  if (!input.agentId || input.status !== "error" || !input.sync) return null;
  return input.sync.getAgentTimelineError(input.agentId);
}

const EMPTY_CHAT_AGENT_STATE: ChatAgentSelectedState = {
  serverId: null,
  id: null,
  status: null,
  cwd: null,
  lastError: null,
  archivedAt: null,
  requiresAttention: false,
  attentionReason: null,
};

function selectChatAgentState(
  state: ReturnType<typeof useSessionStore.getState>,
  serverId: string,
  agentId: string | undefined,
): ChatAgentSelectedState {
  const agent = resolveChatAgentFromSession(state, serverId, agentId);
  if (!agent) return EMPTY_CHAT_AGENT_STATE;
  return {
    serverId: agent.serverId,
    id: agent.id,
    provider: agent.provider,
    status: agent.status,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId,
    capabilities: agent.capabilities,
    currentModeId: agent.currentModeId,
    model: agent.model,
    thinkingOptionId: agent.thinkingOptionId,
    runtimeInfo: agent.runtimeInfo,
    options: agent.options,
    controls: agent.controls,
    lastError: agent.lastError ?? null,
    archivedAt: agent.archivedAt ?? null,
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
  };
}

export function useChatAgentState(serverId: string, agentId: string | undefined) {
  // The outgoing focus cleanup writes to the store before React swaps subscriptions.
  // Keep the old and new agent selectors' snapshots separate during that overlap.
  return useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectChatAgentState(state, serverId, agentId),
    shallow,
  );
}

function buildChatAgentFromState(
  state: ChatAgentStateShape,
  projectPlacement: Agent["projectPlacement"] | null,
): AgentScreenAgent | null {
  if (!state.serverId || !state.id || !state.status || !state.cwd) {
    return null;
  }
  return {
    serverId: state.serverId,
    id: state.id,
    provider: state.provider,
    status: state.status,
    cwd: state.cwd,
    workspaceId: state.workspaceId,
    capabilities: state.capabilities,
    currentModeId: state.currentModeId,
    model: state.model,
    thinkingOptionId: state.thinkingOptionId,
    runtimeInfo: state.runtimeInfo,
    options: state.options,
    controls: state.controls,
    lastError: state.lastError ?? null,
    projectPlacement,
  };
}

const SWITCH_DRAFT_CONTENT: FirstContent = { kind: "fallthrough", view: "draft" };
const SWITCH_CHAT_CONTENT: FirstContent = { kind: "fallthrough", view: "chat" };

function resolveReadyChatSwitchContent(input: {
  showHistorySyncOverlay: boolean;
  isInitialHistoryHidden: boolean;
  /** Nothing on this device can draw the conversation; only the host can. */
  awaitsHostHistory: boolean;
  showHistorySyncError: boolean;
  hasDraft: boolean;
}): FirstContent {
  if (input.showHistorySyncOverlay || input.isInitialHistoryHidden) {
    return loadingSwitchContent(input.awaitsHostHistory ? "host" : "cache");
  }
  if (input.showHistorySyncError) return SWITCH_ERROR_CONTENT;
  if (input.hasDraft) return SWITCH_DRAFT_CONTENT;
  return SWITCH_CHAT_CONTENT;
}

function AgentNotFoundView() {
  const { t } = useTranslation();
  const switchDestination = useSwitchDestination();
  useSwitchDestinationReport(switchDestination, SWITCH_ERROR_CONTENT);
  return (
    <View style={styles.container} testID="agent-not-found">
      <View style={styles.errorContainer}>
        <Text style={styles.errorText}>{t("agentPanel.states.notFound")}</Text>
      </View>
    </View>
  );
}

function AgentLoadErrorView({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation();
  const switchDestination = useSwitchDestination();
  useSwitchDestinationReport(switchDestination, SWITCH_ERROR_CONTENT);
  return (
    <View style={styles.container} testID="agent-load-error">
      <View style={styles.errorContainer}>
        <Text style={styles.errorText}>{t("agentPanel.states.failedToLoad")}</Text>
        <Text style={styles.statusText}>{message}</Text>
        <View style={styles.errorAction}>
          <Button variant="secondary" onPress={onRetry} testID="agent-load-error-retry">
            {t("common.actions.retry")}
          </Button>
        </View>
      </View>
    </View>
  );
}

/** A draft has no agent to wait for; an agent shows its loading and error states until ready. */
function renderConversationNonReadyView(args: {
  serverId: string;
  draft: DraftConversation | null;
  agentId: string | undefined;
  cwd: string | null;
  viewState: AgentScreenViewState;
  effectiveAgent: AgentScreenAgent | null;
  onRetryLoad: () => void;
}): React.ReactElement | null {
  if (args.draft) {
    return null;
  }
  invariant(args.agentId, "agent id is defined when the conversation is not a draft");
  const nonReadyView = renderChatAgentNonReadyView({ ...args, agentId: args.agentId });
  if (nonReadyView) {
    return nonReadyView;
  }
  invariant(args.effectiveAgent, "effectiveAgent is defined when the non-ready view is absent");
  invariant(args.cwd, "agent cwd is defined when agent content is ready");
  return null;
}

function renderChatAgentNonReadyView(args: {
  serverId: string;
  agentId: string;
  viewState: AgentScreenViewState;
  effectiveAgent: AgentScreenAgent | null;
  onRetryLoad: () => void;
}): React.ReactElement | null {
  const { serverId, agentId, viewState, effectiveAgent, onRetryLoad } = args;
  if (viewState.tag === "not_found") {
    return <AgentNotFoundView />;
  }
  if (viewState.tag === "error") {
    return <AgentLoadErrorView message={viewState.message} onRetry={onRetryLoad} />;
  }
  if (viewState.tag === "boot" || !effectiveAgent) {
    return <AgentLoadingView serverId={serverId} agentId={agentId} />;
  }
  return null;
}

/**
 * The placement of the agent's own record. Null means its workspace belongs to no project, so it
 * must not fall through to another record; undefined means no placement has arrived yet.
 */
function selectAgentProjectPlacement(
  state: { sessions: Record<string, SessionState> },
  serverId: string,
  agentId: string | null | undefined,
): Agent["projectPlacement"] {
  if (!agentId) {
    return undefined;
  }
  const session = state.sessions[serverId];
  const agent = session?.agents?.get(agentId) ?? session?.agentDetails?.get(agentId);
  return agent?.projectPlacement;
}

type ConversationTarget = Extract<WorkspaceTabTarget, { kind: "agent" } | { kind: "draft" }>;

/** The agent a conversation shows; a draft has none until its first prompt creates one. */
function resolveConversationAgentId(target: ConversationTarget): string | undefined {
  return target.kind === "agent" ? target.agentId.trim() || undefined : undefined;
}

/**
 * Where a conversation is shown. A pane is a workspace tab or sheet; an embed is a plugin's
 * `AgentChat`, which has no tab to retarget or close and shows a composer only when asked.
 * `id` names the viewer: the tab in a pane, the embed instance otherwise.
 */
export type ConversationSurface =
  | { kind: "pane"; id: string; host: PaneHost }
  | {
      kind: "embed";
      id: string;
      composer: EmbeddedComposer | null;
      /** The pane or screen around the embed is the one in front. */
      isActive: boolean;
      /** Makes this embed the one that owns the composer's keys. */
      claimFocus: () => void;
    };

export interface EmbeddedComposer {
  /** `chat` is the agent tab's composer; `message` is a text box and Send. */
  inputMode: Extract<ComposerInputMode, "chat" | "message">;
  /** Replaces the default placeholder. */
  placeholder: string | undefined;
  /** Takes focus when it opens, where the agent tab's composer would. */
  autoFocus: boolean;
}

/**
 * An embed with a composer is where the user acts on the agent, so while it is in front it clears
 * "needs attention" without key focus. One without a composer is a preview: a plugin can show many
 * at once, and a glance is not the user handling the agent.
 */
function surfaceClearsAttention(surface: ConversationSurface, isPaneFocused: boolean): boolean {
  return surface.kind === "embed" ? surface.composer !== null && surface.isActive : isPaneFocused;
}

/** The track's pills open tabs and sheets of the workspace, which an embed is not in. */
function surfaceShowsTrack(surface: ConversationSurface, hasActiveComposer: boolean): boolean {
  return hasActiveComposer && surface.kind === "pane";
}

function surfaceShowsComposer(surface: ConversationSurface): boolean {
  // The workspace sheet is for looking; Open as tab brings the agent back with its composer.
  return surface.kind === "pane" ? surface.host !== "sheet" : surface.composer !== null;
}

/**
 * Drafts and agents render through one chain so the timeline stays mounted when the draft's
 * first prompt creates the agent and the tab retargets. The agent gates are idle for a draft.
 */
export function AgentConversationPanel() {
  const { workspace, commands, tabId, host } = usePaneContext();
  const { openFileInWorkspace } = commands;
  const target = usePaneTarget();
  const { isInteractive } = usePaneFocus();
  const isCompact = useIsCompactFormFactor();
  const openOutsideDirectory = useOpenOutsideWorkspaceFolder(workspace.serverId);
  const openWorkspaceDirectory = useCallback(
    (directoryPath: string) => {
      openWorkspaceExplorerDirectory({
        workspace,
        directoryPath,
        isCompact,
        onOutsideDirectory: openOutsideDirectory,
      });
    },
    [isCompact, openOutsideDirectory, workspace],
  );
  const surface = useMemo<ConversationSurface>(
    () => ({ kind: "pane", id: tabId, host }),
    [host, tabId],
  );
  invariant(
    target.kind === "agent" || target.kind === "draft",
    "AgentConversationPanel requires an agent or draft target",
  );

  return (
    <RetainedChatContent>
      <AgentPanelContent
        serverId={workspace.serverId}
        workspace={workspace}
        target={target}
        surface={surface}
        isPaneFocused={isInteractive}
        onOpenWorkspaceFile={openFileInWorkspace}
        onOpenWorkspaceDirectory={openWorkspaceDirectory}
      />
    </RetainedChatContent>
  );
}

export const agentPanelRegistration = definePanel("agent", {
  component: AgentConversationPanel,
  useDescriptor: useAgentDescriptor,
});

export function useDraftPanelDescriptor(
  target: { kind: "draft"; draftId: string },
  context: { serverId: string },
) {
  const createDescriptorState = useCreateFlowStore(
    useShallow((state) => {
      const pending = state.pendingByDraftId[target.draftId];
      if (pending?.serverId !== context.serverId || pending.lifecycle !== "active") {
        return {
          isCreating: false,
          pendingPrompt: null,
        };
      }
      return {
        isCreating: true,
        pendingPrompt: pending.text,
      };
    }),
  );

  return buildDraftPanelDescriptor({
    ...createDescriptorState,
    icon: SquarePen,
  });
}

const EMPTY_STREAM_ITEMS: StreamItem[] = [];
const EMPTY_MESSAGE_SUBMISSIONS = [] as const;
const EMPTY_PENDING_PERMISSIONS = new Map<string, PendingPermission>();
const EMPTY_PENDING_PERMISSION_LIST: PendingPermission[] = [];

type RouteBottomAnchorRequest = ReturnType<typeof deriveRouteBottomAnchorRequest>;

function findActiveCreateHandoff(input: {
  pendingByDraftId: ReturnType<typeof useCreateFlowStore.getState>["pendingByDraftId"];
  serverId: string;
  agentId?: string;
}): boolean {
  if (!input.agentId) {
    return false;
  }
  return Object.values(input.pendingByDraftId).some(
    (pending) =>
      pending.lifecycle === "sent" &&
      pending.serverId === input.serverId &&
      pending.agentId === input.agentId,
  );
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isNotFoundErrorMessage(message: string): boolean {
  return /agent not found|not found/i.test(message);
}

type AgentLookupState =
  | { tag: "idle" }
  | { tag: "loading" }
  | { tag: "not_found"; message: string }
  | { tag: "error"; message: string };

const IDLE_AGENT_LOOKUP: AgentLookupState = { tag: "idle" };
const IDLE_MISSING_AGENT: AgentScreenMissingState = { kind: "idle" };

export function AgentPanelContent({
  serverId,
  workspace,
  target,
  surface,
  isPaneFocused,
  onOpenWorkspaceFile,
  onOpenWorkspaceDirectory,
}: {
  serverId: string;
  workspace: WorkspaceRef | null;
  target: ConversationTarget;
  surface: ConversationSurface;
  isPaneFocused: boolean;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  onOpenWorkspaceDirectory?: (directoryPath: string) => void;
}) {
  const { t } = useTranslation();
  const resolvedAgentId = resolveConversationAgentId(target);
  const resolvedServerId = serverId.trim() || undefined;
  const daemons = useHosts();
  const runtimeServerId = resolvedServerId ?? "";
  useMountedAgentTimeline(runtimeServerId, resolvedAgentId);
  const runtimeClient = useHostRuntimeClient(runtimeServerId);
  const runtimeIsConnected = useHostRuntimeIsConnected(runtimeServerId);
  const runtimeConnectionStatus = useHostRuntimeConnectionStatus(runtimeServerId);
  const runtimeLastError = useHostRuntimeLastError(runtimeServerId);
  const runtimeHelloRejection = useHostRuntimeHelloRejection(runtimeServerId);
  const hasCachedAgent = useSessionStore((state) => {
    if (!resolvedServerId || !resolvedAgentId) return false;
    const session = state.sessions[resolvedServerId];
    return Boolean(
      session?.agents.has(resolvedAgentId) || session?.agentDetails.has(resolvedAgentId),
    );
  });

  const connectionServerId = resolvedServerId ?? null;
  const daemon = connectionServerId
    ? (daemons.find((entry) => entry.serverId === connectionServerId) ?? null)
    : null;
  const serverLabel =
    daemon?.label ?? connectionServerId ?? t("agentPanel.unavailable.selectedHost");
  const isUnknownDaemon = Boolean(connectionServerId && !daemon);
  const connectionStatus: HostRuntimeConnectionStatus =
    isUnknownDaemon && runtimeConnectionStatus === "connecting"
      ? "offline"
      : runtimeConnectionStatus;
  const lastConnectionError = runtimeLastError;

  if (target.kind === "agent" && (!resolvedServerId || (!runtimeClient && !hasCachedAgent))) {
    return (
      <AgentSessionUnavailableState
        serverId={resolvedServerId ?? null}
        serverLabel={serverLabel}
        connectionStatus={connectionStatus}
        lastError={lastConnectionError}
        helloRejection={runtimeHelloRejection}
        isUnknownDaemon={isUnknownDaemon}
        t={t}
      />
    );
  }

  return (
    <AgentPanelBody
      serverId={resolvedServerId ?? serverId}
      workspace={workspace}
      target={target}
      surface={surface}
      isPaneFocused={isPaneFocused}
      client={runtimeClient}
      isConnected={runtimeIsConnected}
      isConnectionRefused={runtimeHelloRejection !== null}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      onOpenWorkspaceDirectory={onOpenWorkspaceDirectory}
    />
  );
}

function AgentPanelBody({
  serverId,
  workspace,
  target,
  surface,
  isPaneFocused,
  client,
  isConnected,
  isConnectionRefused,
  onOpenWorkspaceFile,
  onOpenWorkspaceDirectory,
}: {
  serverId: string;
  workspace: WorkspaceRef | null;
  target: ConversationTarget;
  surface: ConversationSurface;
  isPaneFocused: boolean;
  client: ReturnType<typeof useHostRuntimeClient>;
  isConnected: boolean;
  isConnectionRefused: boolean;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  onOpenWorkspaceDirectory?: (directoryPath: string) => void;
}) {
  const agentId = resolveConversationAgentId(target);
  const { isArchivingAgent: _isArchivingAgent } = useArchiveAgent();
  const hasSession = useSessionStore((state) => Boolean(state.sessions[serverId]));
  const projectPlacement = useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectAgentProjectPlacement(state, serverId, agentId),
    (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b),
  );
  const agentState = useChatAgentState(serverId, agentId);
  const [lookupState, setLookupState] = useKeyedState<AgentLookupState>(
    `${serverId}:${agentId ?? ""}`,
    IDLE_AGENT_LOOKUP,
  );
  const lookupAttemptTokenRef = useRef(0);
  const retryAgentLookup = useCallback(() => setLookupState(IDLE_AGENT_LOOKUP), [setLookupState]);

  // A lookup still in flight for the last agent must not answer for this one.
  useEffect(() => {
    lookupAttemptTokenRef.current += 1;
  }, [agentId, serverId]);

  useEffect(() => {
    if (!agentId) {
      return;
    }
    if (agentState.id) {
      if (lookupState.tag !== "idle") {
        setLookupState({ tag: "idle" });
      }
      return;
    }
    if (!client || !isConnected || !hasSession) {
      return;
    }
    if (lookupState.tag === "loading" || lookupState.tag === "not_found") {
      return;
    }

    setLookupState({ tag: "loading" });
    const attemptToken = ++lookupAttemptTokenRef.current;

    client
      .fetchAgent({ agentId })
      .then((result) => {
        if (attemptToken !== lookupAttemptTokenRef.current) {
          return;
        }
        if (!result) {
          setLookupState({
            tag: "not_found",
            message: `Agent not found: ${agentId}`,
          });
          return;
        }

        getHostRuntimeStore().acceptFetchedAgent(serverId, result);
        setLookupState({ tag: "idle" });
        return;
      })
      .catch((error) => {
        if (attemptToken !== lookupAttemptTokenRef.current) {
          return;
        }
        const message = toErrorMessage(error);
        if (isNotFoundErrorMessage(message)) {
          setLookupState({ tag: "not_found", message });
          return;
        }
        setLookupState({ tag: "error", message });
      });
  }, [
    agentId,
    agentState.id,
    client,
    hasSession,
    isConnected,
    lookupState.tag,
    serverId,
    setLookupState,
  ]);

  if (lookupState.tag === "not_found") {
    return <AgentNotFoundView />;
  }

  if (lookupState.tag === "error") {
    return <AgentLoadErrorView message={lookupState.message} onRetry={retryAgentLookup} />;
  }

  const agent: AgentScreenAgent | null =
    agentState.serverId && agentState.id && agentState.status && agentState.cwd
      ? {
          serverId: agentState.serverId,
          id: agentState.id,
          provider: agentState.provider,
          status: agentState.status,
          cwd: agentState.cwd,
          workspaceId: agentState.workspaceId,
          capabilities: agentState.capabilities,
          currentModeId: agentState.currentModeId,
          model: agentState.model,
          thinkingOptionId: agentState.thinkingOptionId,
          runtimeInfo: agentState.runtimeInfo,
          options: agentState.options,
          controls: agentState.controls,
          lastError: agentState.lastError ?? null,
          projectPlacement,
        }
      : null;

  if (target.kind === "agent" && !agent) {
    return <AgentLoadingView serverId={serverId} agentId={target.agentId} />;
  }

  return (
    <ChatAgentContent
      serverId={serverId}
      workspace={workspace}
      target={target}
      surface={surface}
      isPaneFocused={isPaneFocused}
      client={client}
      isConnected={isConnected}
      isConnectionRefused={isConnectionRefused}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      onOpenWorkspaceDirectory={onOpenWorkspaceDirectory}
    />
  );
}

/**
 * The pane's loading state, for its agent or the agent's history. A visible pane keeps the launch
 * splash up while the cache can still answer; after that the minimal spinner stays in place.
 */
function AgentLoadingState({
  serverId,
  agentId,
  testID,
  reportWait = true,
}: {
  serverId: string;
  agentId: string;
  testID: string;
  reportWait?: boolean;
}) {
  const { t } = useTranslation();
  const isPaneVisible = useRetainedPanelActive();
  const switchDestination = useSwitchDestination();
  const wait = useSessionStore(
    useShallow((state) => selectAgentLoadingWait(state.sessions[serverId], agentId)),
  );
  useNativeSplashHold(isPaneVisible && wait.source === "cache");
  useSwitchDestinationReport(
    reportWait ? switchDestination : null,
    loadingSwitchContent(wait.source),
  );
  if (wait.source === "cache") return <LoadingState testID={testID} />;
  return (
    <LoadingState
      testID={testID}
      accessibilityLabel={
        wait.waitingFor === "agent"
          ? t("agentPanel.states.loadingAgent")
          : t("agentPanel.states.loadingHistory")
      }
    />
  );
}

function AgentLoadingView(props: { serverId: string; agentId: string }) {
  return (
    <View style={styles.container}>
      <AgentLoadingState {...props} testID="agent-loading" />
    </View>
  );
}

function shouldCoverHistorySync(
  viewState: AgentScreenViewState,
  hasImmediatelyRevealableHistory: boolean,
) {
  return (
    viewState.tag === "ready" &&
    viewState.sync.status === "catching_up" &&
    viewState.sync.ui === "overlay" &&
    !(isNative && hasImmediatelyRevealableHistory)
  );
}

function ChatAgentContent({
  serverId,
  workspace,
  target,
  surface,
  isPaneFocused,
  client,
  isConnected,
  isConnectionRefused,
  onOpenWorkspaceFile,
  onOpenWorkspaceDirectory,
}: {
  serverId: string;
  workspace: WorkspaceRef | null;
  target: ConversationTarget;
  surface: ConversationSurface;
  isPaneFocused: boolean;
  client: ReturnType<typeof useHostRuntimeClient>;
  isConnected: boolean;
  isConnectionRefused: boolean;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  onOpenWorkspaceDirectory?: (directoryPath: string) => void;
}) {
  const tabId = surface.id;
  const agentId = resolveConversationAgentId(target);
  const isPaneVisible = useRetainedPanelActive();
  // One tab's conversation. Its timeline and toasts are replaced when the pane shows another one;
  // a draft keeps the key when its tab retargets to the agent.
  const conversationKey = `${workspace?.key ?? serverId}:${tabId}`;
  const { api: toastApi, toast: toastState, dismiss: dismissToast } = useToastHost(conversationKey);
  const { isArchivingAgent } = useArchiveAgent();
  const streamViewRef = useRef<AgentStreamViewHandle>(null);
  const initAttemptTokenRef = useRef(0);
  const routeBottomAnchorRequestRef = useRef<{
    routeKey: string;
    reason: "initial-entry" | "resume";
  } | null>(null);
  const agentState = useChatAgentState(serverId, agentId);
  const projectPlacement = useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectAgentProjectPlacement(state, serverId, agentId),
    (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b),
  );
  const isInitializingFromMap = useSessionStore((state) =>
    agentId ? (state.sessions[serverId]?.initializingAgents?.get(agentId) ?? false) : false,
  );
  const historySyncGeneration = useSessionStore(
    (state) => state.sessions[serverId]?.historySyncGeneration ?? 0,
  );
  const { replicaTimelineStatus, hasImmediatelyRevealableHistory } = useSessionStore(
    useShallow((state) => {
      if (!agentId) {
        return {
          replicaTimelineStatus: "cold" as const,
          hasImmediatelyRevealableHistory: false,
        };
      }
      const timeline = selectAgentTimelineState(state.sessions[serverId], agentId);
      return {
        replicaTimelineStatus: timeline.status,
        hasImmediatelyRevealableHistory:
          timeline.status === "painted" ||
          (timeline.status === "synced" &&
            (timeline.older === "none" || (isNative && timeline.items.length > 0))),
      };
    }),
  );
  const hasAppliedAuthoritativeHistory = replicaTimelineStatus === "synced";
  const agentHistorySyncGeneration = useSessionStore((state) =>
    agentId ? (state.sessions[serverId]?.agentHistorySyncGeneration?.get(agentId) ?? -1) : -1,
  );
  const viewedTimelineSync = useSessionStore(
    (state) => state.sessions[serverId]?.viewedTimelineSync ?? null,
  );
  const subscribeToVisibilityCatchUp = useCallback(
    (listener: () => void) => viewedTimelineSync?.subscribe(listener) ?? (() => {}),
    [viewedTimelineSync],
  );
  const readTimelineStatus = useCallback((): ViewedTimelineStatus => {
    if (!agentId) return "ready";
    // Until the owner is published nothing has confirmed this chat, so its check has not begun.
    return viewedTimelineSync?.getAgentTimelineStatus(agentId) ?? "checking";
  }, [agentId, viewedTimelineSync]);
  const timelineStatus = useSyncExternalStore(
    subscribeToVisibilityCatchUp,
    readTimelineStatus,
    readTimelineStatus,
  );
  const visibilityCatchUpStatus = isPaneVisible ? timelineStatus : "ready";
  const visibilityCatchUpError = readViewedTimelineError({
    agentId,
    status: visibilityCatchUpStatus,
    sync: viewedTimelineSync,
  });
  const hasActiveCreateHandoff = useCreateFlowStore((state) =>
    findActiveCreateHandoff({ pendingByDraftId: state.pendingByDraftId, serverId, agentId }),
  );
  const hasSession = useSessionStore((state) => Boolean(state.sessions[serverId]));
  const [missingAgentState, setMissingAgentState] = useKeyedState<AgentScreenMissingState>(
    `${serverId}:${agentId ?? ""}`,
    IDLE_MISSING_AGENT,
  );

  const hasHydratedHistoryBefore =
    hasAppliedAuthoritativeHistory || replicaTimelineStatus === "painted";

  const reportAttentionError = useCallback(
    (error: unknown) => {
      toastApi.error(toErrorMessage(error));
    },
    [toastApi],
  );
  const attentionController = useAgentAttentionClear({
    agentId,
    client,
    isConnected,
    isAgentDataReady: agentHistorySyncGeneration === historySyncGeneration,
    requiresAttention: agentState.requiresAttention,
    attentionReason: agentState.attentionReason,
    isScreenFocused: surfaceClearsAttention(surface, isPaneFocused),
    workspaceKey: workspace?.key ?? null,
    tabId,
    onError: reportAttentionError,
  });
  const isArchivingCurrentAgent = Boolean(agentId && isArchivingAgent({ serverId, agentId }));

  const isInitializing = agentId ? isInitializingFromMap : false;
  const isHistorySyncing = useMemo(() => {
    if (!agentId || !isInitializing) {
      return false;
    }
    const initKey = getInitKey(serverId, agentId);
    return Boolean(getInitDeferred(initKey));
  }, [agentId, isInitializing, serverId]);
  const needsAuthoritativeSync = useMemo(() => {
    if (!agentId) {
      return false;
    }
    return agentHistorySyncGeneration < historySyncGeneration;
  }, [agentHistorySyncGeneration, agentId, historySyncGeneration]);

  const agent = useMemo<AgentScreenAgent | null>(
    () => buildChatAgentFromState(agentState, projectPlacement),
    [agentState, projectPlacement],
  );
  const continuity = useMemo<AgentScreenContinuity>(() => {
    if (!hasActiveCreateHandoff || !agentId) {
      return { kind: "none" };
    }
    return {
      kind: "optimistic-create",
      agent: {
        serverId,
        id: agentId,
        status: "running",
        cwd: agent?.cwd ?? ".",
        projectPlacement: agent?.projectPlacement ?? null,
      },
    };
  }, [agent, agentId, hasActiveCreateHandoff, serverId]);

  const viewState = useAgentScreenStateMachine({
    routeKey: `${serverId}:${agentId ?? ""}`,
    input: {
      agent: agent ?? null,
      isArchived: agentState.archivedAt !== null,
      missingAgentState,
      isConnected,
      isConnectionRefused,
      isArchivingCurrentAgent,
      isHistorySyncing,
      needsAuthoritativeSync,
      visibilityCatchUpStatus,
      visibilityCatchUpError,
      continuity,
      hasHydratedHistoryBefore,
    },
  });

  const effectiveAgent = viewState.tag === "ready" ? viewState.agent : null;
  const routeEntryKey = agentId ? `${serverId}:${agentId}` : null;
  routeBottomAnchorRequestRef.current = deriveRouteBottomAnchorIntent({
    cachedIntent: routeBottomAnchorRequestRef.current,
    routeKey: routeEntryKey,
    hasAppliedAuthoritativeHistoryAtEntry: hasAppliedAuthoritativeHistory,
  });
  const routeBottomAnchorRequest = useMemo(
    () =>
      deriveRouteBottomAnchorRequest({
        intent: routeBottomAnchorRequestRef.current,
        effectiveAgentId: effectiveAgent?.id ?? null,
      }),
    [effectiveAgent?.id],
  );

  const handleComposerHeightChange = useCallback(
    (_height: number) => {
      if (!agentId) {
        return;
      }
      streamViewRef.current?.prepareForViewportChange();
    },
    [agentId],
  );

  const handleMessageSent = useCallback(() => {
    if (!agentId) {
      return;
    }
    streamViewRef.current?.scrollToBottom("message-sent");
  }, [agentId]);

  const retryAgentLoad = useCallback(() => {
    setMissingAgentState(IDLE_MISSING_AGENT);
    if (!agentId || !viewedTimelineSync) return;
    viewedTimelineSync.retryVisibleAgentTimeline(agentId);
  }, [agentId, setMissingAgentState, viewedTimelineSync]);

  const retryTimelineSync = useCallback(() => {
    if (!agentId || !viewedTimelineSync) return;
    viewedTimelineSync.retryVisibleAgentTimeline(agentId);
  }, [agentId, viewedTimelineSync]);

  useEffect(() => {
    initAttemptTokenRef.current += 1;
  }, [agentId, serverId]);

  useEffect(() => {
    if (!agentId) {
      return;
    }
    if (agentState.archivedAt) {
      return;
    }
    if (agentState.id && hasAppliedAuthoritativeHistory) {
      if (
        missingAgentState.kind === "resolving" ||
        missingAgentState.kind === "not_found" ||
        missingAgentState.kind === "error"
      ) {
        setMissingAgentState(reconcileMissingAgentStateWithPresentAgent);
      }
      return;
    }
    if (
      !client ||
      !viewedTimelineSync ||
      !isPaneVisible ||
      !isConnected ||
      !hasSession ||
      visibilityCatchUpStatus !== "ready"
    ) {
      return;
    }
    if (
      missingAgentState.kind === "resolving" ||
      missingAgentState.kind === "not_found" ||
      missingAgentState.kind === "error"
    ) {
      return;
    }

    setMissingAgentState({ kind: "resolving" });
    const attemptToken = ++initAttemptTokenRef.current;

    Promise.resolve()
      .then(async () => {
        if (attemptToken !== initAttemptTokenRef.current) {
          return;
        }
        const currentSession = useSessionStore.getState().sessions[serverId];
        const currentAgent =
          currentSession?.agents.get(agentId) ?? currentSession?.agentDetails.get(agentId);
        if (!currentAgent) {
          const result = await client.fetchAgent({ agentId });
          if (attemptToken !== initAttemptTokenRef.current) {
            return;
          }
          if (!result) {
            setMissingAgentState({
              kind: "not_found",
              message: `Agent not found: ${agentId}`,
            });
            return;
          }
          getHostRuntimeStore().acceptFetchedAgent(serverId, result);
        }
        if (attemptToken !== initAttemptTokenRef.current) {
          return;
        }
        setMissingAgentState({ kind: "idle" });
        return;
      })
      .catch((error) => {
        if (attemptToken !== initAttemptTokenRef.current) {
          return;
        }
        const message = toErrorMessage(error);
        if (isNotFoundErrorMessage(message)) {
          setMissingAgentState({ kind: "not_found", message });
          return;
        }
        setMissingAgentState({ kind: "error", message });
      });
  }, [
    agentState.id,
    agentState.archivedAt,
    hasAppliedAuthoritativeHistory,
    agentId,
    client,
    hasSession,
    isConnected,
    isPaneVisible,
    missingAgentState.kind,
    serverId,
    setMissingAgentState,
    viewedTimelineSync,
    visibilityCatchUpStatus,
  ]);

  const draft = useMemo<DraftConversation | null>(
    () =>
      target.kind === "draft" && workspace !== null
        ? {
            tabId,
            workspaceId: workspace.workspaceId,
            draftId: target.draftId,
            setup: target.setup,
          }
        : null,
    [tabId, target, workspace],
  );
  const nonReadyView = renderConversationNonReadyView({
    serverId,
    draft,
    agentId,
    cwd: agentState.cwd,
    viewState,
    effectiveAgent,
    onRetryLoad: retryAgentLoad,
  });
  if (nonReadyView) return nonReadyView;
  const showHistorySyncOverlay = shouldCoverHistorySync(viewState, hasImmediatelyRevealableHistory);

  return (
    <ChatAgentReadyContent
      conversationKey={conversationKey}
      serverId={serverId}
      workspace={workspace}
      agentId={agentId ?? tabId}
      draft={draft}
      surface={surface}
      isPaneFocused={isPaneFocused}
      isArchivingCurrentAgent={isArchivingCurrentAgent}
      agentState={agentState}
      effectiveAgent={effectiveAgent}
      routeBottomAnchorRequest={routeBottomAnchorRequest}
      hasAppliedAuthoritativeHistory={hasAppliedAuthoritativeHistory}
      hasCachedHistory={hasImmediatelyRevealableHistory}
      toastApi={toastApi}
      toast={toastState}
      dismiss={dismissToast}
      streamViewRef={streamViewRef}
      handleComposerHeightChange={handleComposerHeightChange}
      handleMessageSent={handleMessageSent}
      sync={viewState.tag === "ready" ? viewState.sync : null}
      hasHistory={viewState.tag === "ready" && viewState.hasHistory}
      isPaneVisible={isPaneVisible}
      showHistorySyncOverlay={showHistorySyncOverlay}
      cwd={agentState.cwd ?? ""}
      retryTimelineSync={retryTimelineSync}
      onAttentionInputFocus={attentionController.clearOnInputFocus}
      onAttentionPromptSend={attentionController.clearOnPromptSend}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      onOpenWorkspaceDirectory={onOpenWorkspaceDirectory}
    />
  );
}

const ChatAgentReadyContent = memo(function ChatAgentReadyContent({
  conversationKey,
  serverId,
  workspace,
  agentId,
  draft,
  surface,
  isPaneFocused,
  isArchivingCurrentAgent,
  agentState,
  effectiveAgent,
  routeBottomAnchorRequest,
  hasAppliedAuthoritativeHistory,
  hasCachedHistory,
  toastApi,
  toast,
  dismiss,
  streamViewRef,
  handleComposerHeightChange,
  handleMessageSent,
  sync,
  hasHistory,
  isPaneVisible,
  showHistorySyncOverlay,
  retryTimelineSync,
  cwd,
  onAttentionInputFocus,
  onAttentionPromptSend,
  onOpenWorkspaceFile,
  onOpenWorkspaceDirectory,
}: {
  conversationKey: string;
  serverId: string;
  workspace: WorkspaceRef | null;
  /** The agent's id, or the tab id while a draft has no agent yet. */
  agentId: string;
  draft: DraftConversation | null;
  surface: ConversationSurface;
  isPaneFocused: boolean;
  isArchivingCurrentAgent: boolean;
  agentState: ChatAgentSelectedState;
  effectiveAgent: AgentScreenAgent | null;
  routeBottomAnchorRequest: RouteBottomAnchorRequest;
  hasAppliedAuthoritativeHistory: boolean;
  hasCachedHistory: boolean;
  toastApi: ToastApi;
  toast: ToastState | null;
  dismiss: DismissToastById;
  streamViewRef: React.RefObject<AgentStreamViewHandle | null>;
  handleComposerHeightChange: (height: number) => void;
  handleMessageSent: () => void;
  sync: AgentScreenReadySyncState | null;
  hasHistory: boolean;
  isPaneVisible: boolean;
  showHistorySyncOverlay: boolean;
  retryTimelineSync: () => void;
  cwd: string;
  onAttentionInputFocus: () => void;
  onAttentionPromptSend: () => void;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  onOpenWorkspaceDirectory?: (directoryPath: string) => void;
}) {
  const { t } = useTranslation();
  const showsComposer = draft !== null || surfaceShowsComposer(surface);
  // The dock lays out fullscreen for the same session the composer edits in.
  const composerEditingSession = useComposerEditingSession("chat");
  const isComposerFullscreen = useComposerFullscreen(composerEditingSession);
  const isWorkspaceRestoring = useWorkspaceArchiveUndoRestoringAgent({
    workspace,
    agentId,
  });
  const hasActiveComposer = !agentState.archivedAt && !isArchivingCurrentAgent;
  const showsTrack = surfaceShowsTrack(surface, hasActiveComposer);
  const focusRestoredComposer = useStableEvent(() => {
    if (isPaneFocused && showsComposer && hasActiveComposer) {
      composerEditingSession.focus();
    }
  });
  // A rewind can answer after this pane has moved to another agent. What it puts back is bound
  // to the agent it started on: that agent's draft always, the view only while it still shows it.
  const isAgentShown = useCommittedKeyGuard(`${workspace?.key ?? serverId}:${agentId}`);
  const handleRewindComplete = useCallback(
    (restoredComposerText: boolean) => {
      if (!isAgentShown()) return;
      streamViewRef.current?.scrollToBottom("rewind");
      if (restoredComposerText) {
        // Defer focus so the editor can apply the restored draft and the menu can start closing.
        requestAnimationFrame(() => {
          if (isAgentShown()) focusRestoredComposer();
        });
      }
    },
    [focusRestoredComposer, isAgentShown, streamViewRef],
  );
  const hasAgentComposer = showsComposer && hasActiveComposer && !draft;
  const parentAgentId = useParentAgentId(serverId, agentId);
  // With a composer the parent is a pill above it; without one, the box takes the composer's place.
  const parentPillAgentId = showsComposer ? parentAgentId : null;
  const rawAgentInputDraft = useLiveAgentInputDraft(buildDraftStoreKey({ serverId, agentId }));
  // Stabilize the agentInputDraft object identity so that memo(AgentComposerSection) can bail out
  // when only toast state changes (which does not affect any draft field).
  const {
    textSource,
    editText,
    replaceText,
    restoreIfEmpty,
    textReplacement,
    attachments,
    setAttachments,
    getRevision,
    clear,
    holdForSend,
    isHydrated,
    attachmentFocusRequestId,
    composerState,
  } = rawAgentInputDraft;
  const agentInputDraft = useMemo(
    (): AgentInputDraft => ({
      textSource,
      editText,
      replaceText,
      restoreIfEmpty,
      textReplacement,
      attachments,
      setAttachments,
      getRevision,
      clear,
      holdForSend,
      isHydrated,
      attachmentFocusRequestId,
      composerState,
    }),
    [
      textSource,
      editText,
      replaceText,
      restoreIfEmpty,
      textReplacement,
      attachments,
      setAttachments,
      getRevision,
      clear,
      holdForSend,
      isHydrated,
      attachmentFocusRequestId,
      composerState,
    ],
  );
  const parentCallout = parentAgentId ? (
    <ParentAgentCallout serverId={serverId} parentAgentId={parentAgentId} />
  ) : null;
  const agentComposerSection = showsComposer ? (
    <RenderProfile id={`AgentComposerSection:${agentId}`}>
      <AgentComposerSection
        agentId={agentId}
        serverId={serverId}
        surface={surface}
        isPaneFocused={isPaneFocused}
        isArchivingCurrentAgent={isArchivingCurrentAgent}
        isWorkspaceRestoring={isWorkspaceRestoring}
        archivedAt={agentState.archivedAt}
        cwd={cwd}
        isSubmitLoading={false}
        agentInputDraft={agentInputDraft}
        editingSession={composerEditingSession}
        onAttentionInputFocus={onAttentionInputFocus}
        onAttentionPromptSend={onAttentionPromptSend}
        onComposerHeightChange={handleComposerHeightChange}
        onMessageSent={handleMessageSent}
      />
    </RenderProfile>
  ) : (
    parentCallout
  );
  const composerSection = draft ? (
    <DraftComposerSection
      // A draft's form and composer belong to that draft alone.
      key={`${serverId}:${draft.draftId}`}
      serverId={serverId}
      draft={draft}
      isPaneFocused={isPaneFocused}
      editingSession={composerEditingSession}
    />
  ) : (
    agentComposerSection
  );
  const historyPresentation = useHistoryPresentation({
    serverId,
    agentId,
    draft,
    sync,
    hasHistory,
    isPaneVisible,
    isInitialEntry: routeBottomAnchorRequest?.reason === "initial-entry",
    hasCachedHistory,
    showHistorySyncOverlay,
  });
  const handleAttentionInteraction = useCallback(() => {
    onAttentionInputFocus();
    return false;
  }, [onAttentionInputFocus]);
  // The list places itself at the newest message once, when it mounts, so it mounts with its
  // messages. Mounted empty, it counts as placed before there is anything to place.
  const streamContent = (
    <View
      testID={`agent-chat-${agentId}`}
      aria-busy={!historyPresentation.isHistoryShown}
      style={animatedStaticStyles.content}
      pointerEvents="box-none"
      onStartShouldSetResponderCapture={handleAttentionInteraction}
    >
      {showsComposer ? null : <SheetAgentFacts serverId={serverId} agentId={agentId} />}
      {draft || hasHistory ? (
        <RenderProfile id={`AgentStreamSection:${agentId}`}>
          <AgentStreamSection
            // The list and its scroll state belong to one conversation. Everything around it
            // rebinds in place.
            key={conversationKey}
            streamViewRef={streamViewRef}
            serverId={serverId}
            workspace={workspace}
            agentId={agentId}
            agent={effectiveAgent}
            draft={draft}
            routeBottomAnchorRequest={routeBottomAnchorRequest}
            hasAppliedAuthoritativeHistory={hasAppliedAuthoritativeHistory}
            isInitialHistoryLoading={historyPresentation.isInitialHistoryLoading}
            revealInitialHistory={historyPresentation.revealInitialHistory}
            suppressInitialHide={historyPresentation.suppressInitialHide}
            reservesTrack={showsTrack}
            onInitialHistoryVisibilityChange={historyPresentation.onInitialHistoryVisibilityChange}
            toast={toastApi}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
            onOpenWorkspaceDirectory={onOpenWorkspaceDirectory}
          />
        </RenderProfile>
      ) : null}
      {showsTrack && !draft ? (
        <AgentTracks agentId={agentId} parentAgentId={parentPillAgentId} />
      ) : null}
    </View>
  );

  // Empty space stays box-none so a tap there reaches the dock background, which closes the
  // keyboard. A new agent's draft has no list to claim it.
  // The history covers live inside this container so they hide only the chat stream and keep the
  // composer visible and interactive.
  const dockContent = (
    <View style={styles.contentContainer} pointerEvents="box-none">
      {streamContent}

      <ChatHistoryStatus
        serverId={serverId}
        agentId={agentId}
        sync={sync}
        historyReplacement={historyPresentation.historyReplacement}
        showHistorySyncOverlay={showHistorySyncOverlay}
        showInitialHistoryOverlay={historyPresentation.showInitialHistoryOverlay}
        onRetry={retryTimelineSync}
      />
    </View>
  );

  const dockOverlay = (
    <TimelineSyncStatus sync={historyPresentation.syncStatus} toast={toast} onDismiss={dismiss} />
  );

  const dock = (
    <ChatSurface
      serverId={serverId}
      disabled={isArchivingCurrentAgent}
      fullscreen={isComposerFullscreen}
    >
      {dockContent}
      {composerSection}
      {dockOverlay}
    </ChatSurface>
  );

  // Not a stable event: each agent's callback writes to its own draft.
  const restoreRewoundDraft = useCallback(
    (rewoundDraft: DraftInput) => {
      if (composerEditingSession.hasAttachments()) return false;
      return restoreIfEmpty(rewoundDraft);
    },
    [composerEditingSession, restoreIfEmpty],
  );
  const content = (
    <RewindComposerRestoreProvider
      restoreIfEmpty={restoreRewoundDraft}
      onRewindComplete={handleRewindComplete}
    >
      {hasAgentComposer ? (
        <AfterWorkspaceSwitch key={`${serverId}:${agentId}`}>
          <RewindCommandCenterRegistration
            serverId={serverId}
            agentId={agentId}
            capabilities={agentState.capabilities}
            timelineSync={historyPresentation.timelineSync}
            enabled={isPaneFocused}
          />
        </AfterWorkspaceSwitch>
      ) : null}
      <View style={styles.root}>
        {dock}

        {isArchivingCurrentAgent ? (
          <View style={styles.archivingOverlay} testID="agent-archiving-overlay">
            <ThemedLoadingSpinner size="large" uniProps={foregroundColorMapping} />
            <Text style={styles.archivingTitle}>{t("agentPanel.states.archivingTitle")}</Text>
          </View>
        ) : null}
      </View>
    </RewindComposerRestoreProvider>
  );
  return wrapAgentCommandProvider({
    enabled: hasAgentComposer,
    serverId,
    agentId,
    workspace,
    editingSession: composerEditingSession,
    children: content,
  });
});

/**
 * What a chat shows while its history gets onto the screen, and what it tells a switch cover above
 * it. The cover and the chat's own loading layers never hide the same content twice.
 */
function useHistoryPresentation({
  serverId,
  agentId,
  draft,
  sync,
  hasHistory,
  isPaneVisible,
  isInitialEntry,
  hasCachedHistory,
  showHistorySyncOverlay,
}: {
  serverId: string;
  agentId: string;
  draft: DraftConversation | null;
  sync: AgentScreenReadySyncState | null;
  hasHistory: boolean;
  isPaneVisible: boolean;
  isInitialEntry: boolean;
  hasCachedHistory: boolean;
  showHistorySyncOverlay: boolean;
}) {
  const showHistorySyncError = sync?.status === "sync_error";
  const historyReplacement = hasHistory ? null : resolveHistoryReplacement(sync);
  const isHistoryUnavailable = historyReplacement !== null;
  const isInitialHistoryLoading =
    isInitialEntry && !hasCachedHistory && !showHistorySyncError && !isHistoryUnavailable;
  // A hidden pane reports no sync progress, but keeps what it shows in place of history.
  const timelineSync = isPaneVisible ? sync : null;
  const { isRevealed, onVisibilityChange: onInitialHistoryOverlayVisibilityChange } =
    useInitialHistoryReveal(agentId);
  const switchDestination = useSwitchDestination();
  // The destination exists exactly while the switch cover is up.
  const isSwitchCovering = switchDestination !== null;
  const isHistorySourceHost = useSessionStore(
    (state) => selectAgentLoadingWait(state.sessions[serverId], agentId).source === "host",
  );
  const awaitsHostHistory = !hasCachedHistory && isHistorySourceHost;
  const presentationInput = {
    isNative,
    hasSynchronousInitialPlacement: hasSynchronousInitialStreamPlacement(),
    isInitialHistoryLoading,
    hasDraft: draft !== null,
    showHistorySyncError,
    isHistoryUnavailable,
    showHistorySyncOverlay,
    isSwitchCovering,
    awaitsHostHistory,
  };
  const presentation = resolveHistoryPresentation({
    ...presentationInput,
    isRevealed,
  });
  const resolveContent = (isHidden: boolean) =>
    resolveReadyChatSwitchContent({
      showHistorySyncOverlay,
      isInitialHistoryHidden: isHidden,
      awaitsHostHistory,
      showHistorySyncError,
      hasDraft: draft !== null,
    });
  const onInitialHistoryVisibilityChange = useStableEvent((visible: boolean) => {
    if (visible && switchDestination) watchdog?.workspaceSwitch.listReady(switchDestination.id);
    onInitialHistoryOverlayVisibilityChange(visible);
    if (!switchDestination) return;
    const nextPresentation = resolveHistoryPresentation({
      ...presentationInput,
      isRevealed: visible,
    });
    const nextContent = resolveContent(nextPresentation.isInitialHistoryHidden);
    if (nextContent.kind === "fallthrough") {
      switchDestination.present(nextContent);
    }
  });
  useSwitchDestinationReport(
    switchDestination,
    resolveContent(presentation.isInitialHistoryHidden),
  );
  return {
    onInitialHistoryVisibilityChange,
    suppressInitialHide: presentation.suppressInitialHide,
    showInitialHistoryOverlay: presentation.showInitialHistoryOverlay,
    isHistoryShown: presentation.isHistoryShown,
    historyReplacement,
    isInitialHistoryLoading,
    revealInitialHistory: hasCachedHistory || showHistorySyncError,
    timelineSync,
    syncStatus: presentation.showsSyncStatus ? timelineSync : null,
  };
}

/** The state the pane shows where a chat's history would be, while none of it has arrived. */
type HistoryReplacement = Extract<
  AgentScreenReadySyncState,
  { status: "reconnecting" } | { status: "sync_error" }
>;

function resolveHistoryReplacement(
  sync: AgentScreenReadySyncState | null,
): HistoryReplacement | null {
  if (sync?.status === "reconnecting" || sync?.status === "sync_error") return sync;
  return null;
}

function useInitialHistoryReveal(agentId: string) {
  const [isRevealed, onVisibilityChange] = useKeyedState(agentId, false);
  return { isRevealed, onVisibilityChange };
}

function ChatHistoryLoadingOverlay({
  serverId,
  agentId,
  showHistorySyncOverlay,
  showInitialHistoryOverlay,
}: {
  serverId: string;
  agentId: string;
  showHistorySyncOverlay: boolean;
  showInitialHistoryOverlay: boolean;
}) {
  const { t } = useTranslation();
  if (showHistorySyncOverlay) {
    return (
      <View style={styles.historySyncOverlay}>
        <AgentLoadingState
          serverId={serverId}
          agentId={agentId}
          testID="agent-history-overlay"
          reportWait={false}
        />
      </View>
    );
  }
  if (showInitialHistoryOverlay) {
    return (
      <View style={[styles.historySyncOverlay, styles.initialHistoryOverlay]}>
        <LoadingState
          testID="agent-initial-fill"
          accessibilityLabel={t("agentPanel.states.loadingHistory")}
        />
      </View>
    );
  }
  return null;
}

/**
 * What the pane says about the history over the chat stream. A chat with none of its history
 * gets a cover in its place, so it never claims to have no messages.
 */
function ChatHistoryStatus({
  serverId,
  agentId,
  sync,
  historyReplacement,
  showHistorySyncOverlay,
  showInitialHistoryOverlay,
  onRetry,
}: {
  serverId: string;
  agentId: string;
  sync: AgentScreenReadySyncState | null;
  historyReplacement: HistoryReplacement | null;
  showHistorySyncOverlay: boolean;
  showInitialHistoryOverlay: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (historyReplacement?.status === "reconnecting") {
    return (
      <View style={styles.historySyncOverlay} testID="agent-history-offline">
        <ThemedLoadingSpinner size="small" uniProps={foregroundMutedColorMapping} />
        <Text style={styles.statusText}>{t("agentPanel.states.reconnecting")}</Text>
      </View>
    );
  }
  if (historyReplacement?.status === "sync_error") {
    return (
      <View style={styles.historySyncOverlay}>
        <TimelineSyncErrorCallout
          title={t("agentPanel.states.failedToLoad")}
          detail={historyReplacement.message}
          isRetrying={historyReplacement.isRetrying}
          onRetry={onRetry}
        />
      </View>
    );
  }
  return (
    <>
      {sync?.status === "sync_error" ? (
        <TimelineSyncErrorCallout
          title={t("agentPanel.states.timelineSyncFailed")}
          isRetrying={sync.isRetrying}
          onRetry={onRetry}
        />
      ) : null}
      <ChatHistoryLoadingOverlay
        serverId={serverId}
        agentId={agentId}
        showHistorySyncOverlay={showHistorySyncOverlay}
        showInitialHistoryOverlay={showInitialHistoryOverlay}
      />
    </>
  );
}

function wrapAgentCommandProvider({
  enabled,
  serverId,
  agentId,
  workspace,
  editingSession,
  children,
}: {
  enabled: boolean;
  serverId: string;
  agentId: string;
  workspace: WorkspaceRef | null;
  editingSession: ComposerEditingSession;
  children: ReactNode;
}) {
  return (
    <AgentCommandsProvider
      serverId={serverId}
      agentId={agentId}
      workspaceId={workspace?.workspaceId ?? null}
      editingSession={editingSession}
      enabled={enabled}
    >
      {children}
    </AgentCommandsProvider>
  );
}

function ChatSurface({
  serverId,
  children,
  disabled,
  fullscreen,
}: {
  serverId: string;
  children: [ReactNode, ReactNode, ReactNode];
  disabled: boolean;
  fullscreen: boolean;
}) {
  // The tracks above the composer open their pages from outside it, so focusing the composer
  // closes everything the chat opened.
  return (
    <OverlayDismissalScope>
      <ChatColumnRailSurface serverId={serverId}>
        <FileDropZone style={styles.container} disabled={disabled}>
          <WorkspaceFileDropZone style={styles.container} disabled={disabled}>
            <ComposerDock fullscreen={fullscreen}>{children}</ComposerDock>
          </WorkspaceFileDropZone>
        </FileDropZone>
      </ChatColumnRailSurface>
    </OverlayDismissalScope>
  );
}

function TimelineSyncErrorCallout({
  title,
  detail,
  isRetrying,
  onRetry,
}: {
  title: string;
  /** The host's own words, when the callout is all the chat has to show. */
  detail?: string | null;
  isRetrying: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const railPadding = useChatColumnRailPadding();
  const railStyle = useMemo(() => [styles.timelineSyncCalloutRail, railPadding], [railPadding]);
  return (
    <View style={railStyle}>
      <View style={styles.timelineSyncCalloutContent}>
        <View style={styles.timelineSyncCallout} testID="agent-timeline-sync-error">
          <View style={styles.timelineSyncCalloutCopy}>
            <Text style={styles.timelineSyncCalloutText}>{title}</Text>
            {detail ? <Text style={styles.timelineSyncCalloutText}>{detail}</Text> : null}
          </View>
          <Button
            variant="secondary"
            onPress={onRetry}
            disabled={isRetrying}
            testID="agent-timeline-sync-retry"
          >
            {isRetrying ? t("agentPanel.states.timelineSyncRetrying") : t("common.actions.retry")}
          </Button>
        </View>
      </View>
    </View>
  );
}

/**
 * What the composer's controls and context meter would show, as one line, for an agent shown
 * without its composer.
 */
function SheetAgentFacts({ serverId, agentId }: { serverId: string; agentId: string }) {
  const text = useAgentFactsLine(serverId, agentId);
  return text ? <PaneSubtitle text={text} testID="agent-pane-subtitle" /> : null;
}

const AgentStreamSection = memo(function AgentStreamSection({
  streamViewRef,
  serverId,
  workspace,
  agentId,
  agent,
  draft,
  routeBottomAnchorRequest,
  hasAppliedAuthoritativeHistory,
  isInitialHistoryLoading,
  revealInitialHistory,
  suppressInitialHide,
  reservesTrack,
  onInitialHistoryVisibilityChange,
  toast,
  onOpenWorkspaceFile,
  onOpenWorkspaceDirectory,
}: {
  streamViewRef: React.RefObject<AgentStreamViewHandle | null>;
  serverId: string;
  workspace: WorkspaceRef | null;
  agentId?: string;
  agent: AgentScreenAgent | null;
  draft: DraftConversation | null;
  routeBottomAnchorRequest: RouteBottomAnchorRequest;
  hasAppliedAuthoritativeHistory: boolean;
  isInitialHistoryLoading: boolean;
  revealInitialHistory: boolean;
  suppressInitialHide: boolean;
  /** Whether the composer's track bar sits over the bottom of the stream. */
  reservesTrack: boolean;
  onInitialHistoryVisibilityChange?: (visible: boolean) => void;
  toast: ReturnType<typeof useToastHost>["api"];
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  onOpenWorkspaceDirectory?: (directoryPath: string) => void;
}) {
  const isCompactFormFactor = useIsCompactFormFactor();
  // The track bar's space is reserved whenever the bar is mounted, pills or not: pills come and go
  // every turn, and the transcript must not jump with them.
  const bottomOverlayTailClearance = reservesTrack
    ? resolveComposerTrackTailClearance(isCompactFormFactor)
    : 0;
  const bottomOverlayControlClearance = reservesTrack
    ? resolveComposerTrackControlClearance(isCompactFormFactor)
    : 0;
  const streamItemsRaw = useAgentStreamTail(serverId, agentId);
  const pendingMessageSubmissions = useSessionStore(
    useShallow((state) =>
      agentId
        ? getActiveMessageSubmissions(state.sessions[serverId]?.messageSubmissions.get(agentId))
        : EMPTY_MESSAGE_SUBMISSIONS,
    ),
  );
  const turnPresentation = useSessionStore(
    useShallow((state) =>
      agentId
        ? selectAgentTimelineTurnPresentation(state.sessions[serverId], agentId)
        : { isActive: false, isCancelling: false, startedAt: null, turnId: null },
    ),
  );
  const streamItems = streamItemsRaw ?? EMPTY_STREAM_ITEMS;
  const pendingPermissionList = useStoreWithEqualityFn(
    useSessionStore,
    (state) => {
      if (!agentId) {
        return EMPTY_PENDING_PERMISSION_LIST;
      }
      const allPendingPermissions = state.sessions[serverId]?.pendingPermissions;
      if (!allPendingPermissions) {
        return EMPTY_PENDING_PERMISSION_LIST;
      }
      const filtered: PendingPermission[] = [];
      for (const permission of allPendingPermissions.values()) {
        if (permission.agentId === agentId) {
          filtered.push(permission);
        }
      }
      return filtered.length > 0 ? filtered : EMPTY_PENDING_PERMISSION_LIST;
    },
    shallow,
  );
  const pendingPermissions = useMemo(() => {
    if (pendingPermissionList.length === 0) {
      return EMPTY_PENDING_PERMISSIONS;
    }
    return new Map(pendingPermissionList.map((permission) => [permission.key, permission]));
  }, [pendingPermissionList]);
  // A draft's timeline exists only while its first prompt creates the agent. The created agent's
  // timeline then replaces this input in the same mounted view.
  const draftTimeline = useDraftTimeline({ serverId, draft });

  if (draftTimeline) {
    return (
      <AgentStreamView
        ref={streamViewRef}
        agentId={draftTimeline.agent.id}
        serverId={serverId}
        workspace={workspace ?? undefined}
        context={draftTimeline.agent}
        streamItems={draftTimeline.streamItems}
        pendingPermissions={EMPTY_PENDING_PERMISSIONS}
        bottomOverlayTailClearance={bottomOverlayTailClearance}
        bottomOverlayControlClearance={bottomOverlayControlClearance}
        toast={toast}
        pendingMessageSubmissions={draftTimeline.pendingMessageSubmissions}
        turnPresentation={draftTimeline.turnPresentation}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        onOpenWorkspaceDirectory={onOpenWorkspaceDirectory}
      />
    );
  }
  if (!agent) {
    return null;
  }
  return (
    <AgentStreamView
      ref={streamViewRef}
      agentId={agent.id}
      serverId={serverId}
      workspace={workspace ?? undefined}
      context={agent}
      streamItems={streamItems}
      pendingPermissions={pendingPermissions}
      routeBottomAnchorRequest={routeBottomAnchorRequest}
      isAuthoritativeHistoryReady={hasAppliedAuthoritativeHistory}
      isInitialHistoryLoading={isInitialHistoryLoading}
      revealInitialHistory={revealInitialHistory}
      suppressInitialHide={suppressInitialHide}
      onInitialHistoryVisibilityChange={onInitialHistoryVisibilityChange}
      bottomOverlayTailClearance={bottomOverlayTailClearance}
      bottomOverlayControlClearance={bottomOverlayControlClearance}
      toast={toast}
      pendingMessageSubmissions={pendingMessageSubmissions}
      turnPresentation={turnPresentation}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      onOpenWorkspaceDirectory={onOpenWorkspaceDirectory}
    />
  );
});

/** The draft's composer, which creates the agent and retargets this tab to it. */
function DraftComposerSection({
  serverId,
  draft,
  isPaneFocused,
  editingSession,
}: {
  serverId: string;
  draft: DraftConversation;
  isPaneFocused: boolean;
  editingSession: ComposerEditingSession;
}) {
  const { workspace, commands } = usePaneContext();
  const { openImportSheet, retargetCurrentTab } = commands;
  const handOffDraftPrompt = useHandOffDraftPrompt();
  const handleCreated = useCallback(
    (agentSnapshot: Parameters<typeof normalizeAgentSnapshot>[0]) => {
      const normalized = normalizeAgentSnapshot(agentSnapshot, serverId);
      const agent = applyLegacyDaemonWorkspaceOwnership({ serverId, agent: normalized });
      getHostRuntimeStore().acceptAgentSnapshot(serverId, agent);
      handOffDraftPrompt(agentSnapshot.id);
      retargetCurrentTab({ kind: "agent", agentId: agentSnapshot.id });
    },
    [handOffDraftPrompt, retargetCurrentTab, serverId],
  );

  return (
    <WorkspaceDraftComposer
      workspace={workspace}
      tabId={draft.tabId}
      draftId={draft.draftId}
      initialSetup={draft.setup}
      isPaneFocused={isPaneFocused}
      editingSession={editingSession}
      onCreated={handleCreated}
      onOpenImportSheet={openImportSheet}
    />
  );
}

const AgentComposerSection = memo(function AgentComposerSection({
  agentId,
  serverId,
  surface,
  isPaneFocused,
  isArchivingCurrentAgent,
  isWorkspaceRestoring,
  archivedAt,
  cwd,
  isSubmitLoading,
  agentInputDraft,
  editingSession,
  onAttentionInputFocus,
  onAttentionPromptSend,
  onComposerHeightChange,
  onMessageSent,
}: {
  agentId?: string;
  serverId: string;
  surface: ConversationSurface;
  isPaneFocused: boolean;
  isArchivingCurrentAgent: boolean;
  isWorkspaceRestoring: boolean;
  archivedAt: Date | null;
  cwd: string;
  isSubmitLoading: boolean;
  agentInputDraft: AgentInputDraft;
  editingSession: ComposerEditingSession;
  onAttentionInputFocus: () => void;
  onAttentionPromptSend: () => void;
  onComposerHeightChange: (height: number) => void;
  onMessageSent: () => void;
}) {
  if (!agentId) {
    return null;
  }
  if (archivedAt) {
    return (
      <ArchivedAgentCallout
        key={`${serverId}:${agentId}`}
        serverId={serverId}
        agentId={agentId}
        isWorkspaceRestoring={isWorkspaceRestoring}
      />
    );
  }
  if (isArchivingCurrentAgent) {
    return null;
  }

  const composer: AgentComposerProps = {
    agentId,
    serverId,
    isPaneFocused,
    cwd,
    isSubmitLoading,
    agentInputDraft,
    editingSession,
    onAttentionInputFocus,
    onAttentionPromptSend,
    onComposerHeightChange,
    onMessageSent,
  };
  if (surface.kind === "embed") {
    return surface.composer ? (
      <EmbeddedAgentComposer {...composer} options={surface.composer} surface={surface} />
    ) : null;
  }
  return <PaneAgentComposer {...composer} />;
});

interface AgentComposerProps {
  agentId: string;
  serverId: string;
  isPaneFocused: boolean;
  cwd: string;
  isSubmitLoading: boolean;
  agentInputDraft: AgentInputDraft;
  editingSession: ComposerEditingSession;
  onAttentionInputFocus: () => void;
  onAttentionPromptSend: () => void;
  onComposerHeightChange: (height: number) => void;
  onMessageSent: () => void;
}

/** What differs between the composer of a workspace tab and that of an embed. */
interface AgentComposerSurfaceProps {
  workspaceId: string | null;
  onClientSlashCommand: (command: ClientSlashCommand) => Promise<void>;
  attachmentScopeKeys?: readonly string[];
  onOpenWorkspaceAttachment?: (attachment: WorkspaceComposerAttachment) => void;
  autoFocus: boolean;
  inputMode?: ComposerInputMode;
  placeholder?: string;
}

function AgentComposer({
  agentId,
  serverId,
  isPaneFocused,
  cwd,
  isSubmitLoading,
  agentInputDraft,
  editingSession,
  onAttentionInputFocus,
  onAttentionPromptSend,
  onComposerHeightChange,
  onMessageSent,
  workspaceId,
  onClientSlashCommand,
  attachmentScopeKeys,
  onOpenWorkspaceAttachment,
  autoFocus,
  inputMode,
  placeholder,
}: AgentComposerProps & AgentComposerSurfaceProps) {
  const isRewinding = useIsRewinding(serverId, agentId);
  const isCompactFormFactor = useIsCompactFormFactor();
  const { onLayout: onInputAreaLayout, isBelow: isCompactComposerLayout } = useContainerWidthBelow(
    COMPACT_CONTENT_WIDTH,
    { initialIsBelow: isCompactFormFactor },
  );
  const returnToTab = useReturnToPaneTab();
  const dictationTarget = useMemo<DictationTarget>(() => {
    const draftKey = buildDraftStoreKey({ serverId, agentId });
    return { key: draftKey, sendsTo: draftKey, open: returnToTab };
  }, [agentId, returnToTab, serverId]);
  return (
    <View style={animatedStaticStyles.inputAreaWrapper} onLayout={onInputAreaLayout}>
      <Composer
        agentId={agentId}
        dictationTarget={dictationTarget}
        serverId={serverId}
        workspaceId={workspaceId}
        blurOnSubmit={hasSoftwareKeyboard}
        isPaneFocused={isPaneFocused}
        textSource={agentInputDraft.textSource}
        onChangeText={agentInputDraft.editText}
        textReplacement={agentInputDraft.textReplacement}
        attachments={agentInputDraft.attachments}
        attachmentScopeKeys={attachmentScopeKeys}
        onOpenWorkspaceAttachment={onOpenWorkspaceAttachment}
        onChangeAttachments={agentInputDraft.setAttachments}
        cwd={cwd}
        getDraftRevision={agentInputDraft.getRevision}
        clearDraft={agentInputDraft.clear}
        holdDraftForSend={agentInputDraft.holdForSend}
        editingSession={editingSession}
        autoFocus={autoFocus}
        autoFocusKey={String(agentInputDraft.attachmentFocusRequestId)}
        isSubmitLoading={isSubmitLoading}
        isSubmitBlocked={isRewinding}
        onAttentionInputFocus={onAttentionInputFocus}
        onAttentionPromptSend={onAttentionPromptSend}
        onComposerHeightChange={onComposerHeightChange}
        onMessageSent={onMessageSent}
        onClientSlashCommand={onClientSlashCommand}
        inputMode={inputMode}
        placeholder={placeholder}
        isCompactLayout={isCompactComposerLayout}
      />
    </View>
  );
}

/** A workspace tab's composer: `/exit` and `/clear` close or retarget the tab. */
function PaneAgentComposer(props: AgentComposerProps) {
  const { agentId, serverId, cwd } = props;
  const isCompactFormFactor = useIsCompactFormFactor();
  const { workspace, tabId, commands } = usePaneContext();
  const { retargetCurrentTab } = commands;
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const { archiveAgent } = useArchiveAgent();
  const closeWorkspaceTab = useWorkspaceLayoutStore((state) => state.closeTab);
  const unpinWorkspaceAgent = useWorkspaceLayoutStore((state) => state.unpinAgent);
  const workspaceAttachmentScopeKey = useWorkspaceAttachmentScopeKey({
    serverId,
    cwd,
    workspaceId: workspace.workspaceId,
  });
  const attachmentScopeKeys = useMemo(
    () => [workspaceAttachmentScopeKey],
    [workspaceAttachmentScopeKey],
  );
  const handleOpenWorkspaceAttachment = useCallback(
    (attachment: WorkspaceComposerAttachment) => {
      if (attachment.kind !== "review") {
        return;
      }
      openWorkspaceChanges({
        isCompact: isCompactFormFactor,
        workspaceKey: workspace.key,
        preferences: openInSidePane,
      });
    },
    [isCompactFormFactor, openInSidePane, workspace.key],
  );

  const handleClientSlashCommand = useCallback(
    async (command: ClientSlashCommand) => {
      const agent = resolveChatAgentFromSession(useSessionStore.getState(), serverId, agentId);
      if (!agent) {
        throw new Error("Agent not found");
      }

      unpinWorkspaceAgent(workspace.key, agentId);

      if (command.kind === "replace-agent-with-draft") {
        retargetCurrentTab({
          kind: "draft",
          draftId: generateDraftId(),
          setup: buildDraftAgentSetup(agent),
        });
      } else {
        closeWorkspaceTab(workspace.key, tabId);
      }

      await archiveAgent({ serverId, agentId });
    },
    [
      agentId,
      archiveAgent,
      closeWorkspaceTab,
      retargetCurrentTab,
      serverId,
      tabId,
      unpinWorkspaceAgent,
      workspace.key,
    ],
  );

  return (
    <AgentComposer
      {...props}
      workspaceId={workspace.workspaceId}
      onClientSlashCommand={handleClientSlashCommand}
      attachmentScopeKeys={attachmentScopeKeys}
      onOpenWorkspaceAttachment={handleOpenWorkspaceAttachment}
      autoFocus
    />
  );
}

/**
 * Whether an embed's composer takes focus now. A tab's composer does each time its pane regains
 * focus; an embed's does once, when the chat opens, because the plugin's own fields share its pane.
 * Autofocus needs the embed to own the keys, which otherwise takes a press, so this claims them.
 */
function useEmbedAutoFocus({
  requested,
  surface: { isActive, claimFocus },
  isPaneFocused,
}: {
  requested: boolean;
  surface: Extract<ConversationSurface, { kind: "embed" }>;
  isPaneFocused: boolean;
}): boolean {
  const isCompact = useIsCompactFormFactor();
  const { finePointer } = usePointerCapabilities();
  const isInOverlay = useCurrentOverlayLayer() > 0;
  const isAllowed = requested && !hasSoftwareKeyboard && !isCompact && finePointer;
  const hasOpened = useRef(false);
  const [autoFocus, setAutoFocus] = useState(false);

  useEffect(() => {
    if (hasOpened.current || !isActive) return;
    hasOpened.current = true;
    if (!isAllowed) return;
    // The user may have reached a text field while the chat loaded. One behind the overlay the chat
    // is in, such as the field that opened it, does not count.
    const isEditorBehind =
      isInOverlay && getFocusedEditor() !== null && getFocusedOverlaySurface() === null;
    if (hasFocusedTextInput() && !isEditorBehind) return;
    claimFocus();
    setAutoFocus(true);
  }, [claimFocus, isActive, isAllowed, isInOverlay]);

  useEffect(() => {
    if (!isPaneFocused) return;
    return () => setAutoFocus(false);
  }, [isPaneFocused]);

  return autoFocus;
}

/**
 * The composer of an embed. It has no tab: `/clear` archives the agent and opens a fresh draft in
 * the agent's workspace, as forking to a tab does. It takes focus on mount only when the plugin asks;
 * the plugin's screen decides where the user starts.
 */
function EmbeddedAgentComposer({
  options,
  surface,
  ...props
}: AgentComposerProps & {
  options: EmbeddedComposer;
  surface: Extract<ConversationSurface, { kind: "embed" }>;
}) {
  const { agentId, serverId } = props;
  const workspaceId = useSessionStore(
    (state) => resolveChatAgentFromSession(state, serverId, agentId)?.workspaceId ?? null,
  );
  const { archiveAgent } = useArchiveAgent();
  const handleClientSlashCommand = useCallback(
    async (command: ClientSlashCommand) => {
      const agent = resolveChatAgentFromSession(useSessionStore.getState(), serverId, agentId);
      if (!agent) {
        throw new Error("Agent not found");
      }
      if (command.kind === "replace-agent-with-draft") {
        if (!agent.workspaceId) {
          throw new Error("This agent has no workspace to start a draft in");
        }
        navigateToWorkspace({
          serverId,
          workspaceId: agent.workspaceId,
          target: { kind: "draft", draftId: generateDraftId(), setup: buildDraftAgentSetup(agent) },
        });
      }
      await archiveAgent({ serverId, agentId });
    },
    [agentId, archiveAgent, serverId],
  );

  // The composer's own Cmd+L handler runs only once this embed owns the keys, which a screen
  // with no focused embed has not decided yet. This one sits in the surrounding scope, so the
  // owning embed's handler still wins and this takes over only when none does.
  const { editingSession } = props;
  useActionHandler(
    "paseo.message-input.focus",
    () => {
      surface.claimFocus();
      editingSession.focus();
    },
    { enabled: surface.isActive },
  );

  const autoFocus = useEmbedAutoFocus({
    requested: options.autoFocus,
    surface,
    isPaneFocused: props.isPaneFocused,
  });

  return (
    <AgentComposer
      {...props}
      workspaceId={workspaceId}
      onClientSlashCommand={handleClientSlashCommand}
      autoFocus={autoFocus}
      inputMode={options.inputMode}
      placeholder={options.placeholder}
    />
  );
}

function AgentSessionUnavailableState({
  serverId,
  serverLabel,
  connectionStatus,
  lastError,
  helloRejection,
  isUnknownDaemon = false,
  t,
}: {
  serverId: string | null;
  serverLabel: string;
  connectionStatus: HostRuntimeConnectionStatus;
  lastError: string | null;
  helloRejection: DaemonHelloRejection | null;
  isUnknownDaemon?: boolean;
  t: TFunction;
}) {
  const switchDestination = useSwitchDestination();
  useSwitchDestinationReport(switchDestination, SWITCH_ERROR_CONTENT);

  if (isUnknownDaemon) {
    return (
      <View style={styles.container}>
        <View style={styles.centerState}>
          <Text style={styles.errorText}>
            {t("agentPanel.unavailable.unknownHost", { serverLabel })}
          </Text>
          <Text style={styles.statusText}>{t("agentPanel.unavailable.addHost")}</Text>
        </View>
      </View>
    );
  }

  if (helloRejection && serverId) {
    return (
      <View style={styles.container}>
        <View style={styles.centerState}>
          <HostRefusalAlert
            serverId={serverId}
            hostName={serverLabel}
            rejection={helloRejection}
            testID="agent-panel-refusal-alert"
          />
        </View>
      </View>
    );
  }

  const isConnecting = connectionStatus === "connecting";
  const isPreparingSession = connectionStatus === "online";

  return (
    <View style={styles.container}>
      <View style={styles.centerState}>
        {isConnecting || isPreparingSession ? (
          <>
            <ThemedLoadingSpinner size="large" uniProps={foregroundMutedColorMapping} />
            <Text style={styles.loadingText}>
              {isPreparingSession
                ? t("agentPanel.unavailable.preparingSession", { serverLabel })
                : t("agentPanel.unavailable.connecting", { serverLabel })}
            </Text>
            <Text style={styles.statusText}>
              {isPreparingSession
                ? t("agentPanel.unavailable.showSoon")
                : t("agentPanel.unavailable.showWhenOnline", { serverLabel })}
            </Text>
          </>
        ) : (
          <>
            <Text style={styles.offlineTitle}>
              {t("agentPanel.unavailable.reconnectingTo", { serverLabel })}
            </Text>
            <Text style={styles.offlineDescription}>
              {t("agentPanel.unavailable.showAgainWhenReachable", { serverLabel })}
            </Text>
            {lastError ? <Text style={styles.offlineDetails}>{lastError}</Text> : null}
          </>
        )}
      </View>
    </View>
  );
}

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});
const foregroundColorMapping = (theme: Theme) => ({
  color: theme.colors.foreground,
});

const animatedStaticStyles = RNStyleSheet.create({
  content: {
    flex: 1,
  },
  inputAreaWrapper: {
    width: "100%",
    flexShrink: 1,
    // Content-sized inline; fills the dock's fullscreen slot.
    flexGrow: 1,
  },
});

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  contentContainer: {
    flex: 1,
    overflow: "hidden",
    ...(isWeb ? { userSelect: "none" as const } : {}),
  },
  timelineSyncCalloutRail: {
    width: "100%",
    alignItems: "center",
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[2],
  },
  timelineSyncCalloutContent: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
  },
  timelineSyncCallout: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.statusDanger,
    borderRadius: theme.borderRadius["2xl"],
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
  },
  timelineSyncCalloutCopy: {
    flexShrink: 1,
  },
  timelineSyncCalloutText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  historySyncOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: theme.colors.surface0,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 40,
  },
  initialHistoryOverlay: {
    pointerEvents: "none",
  },
  archivingOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(8, 10, 14, 0.86)",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[8],
    gap: theme.spacing[3],
    zIndex: 50,
  },
  archivingTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    textAlign: "center",
  },
  loadingText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[6],
    gap: theme.spacing[3],
  },
  errorContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  errorText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  errorAction: {
    marginTop: theme.spacing[4],
  },
  statusText: {
    marginTop: theme.spacing[2],
    textAlign: "center",
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  offlineTitle: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    textAlign: "center",
  },
  offlineDescription: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  offlineDetails: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
}));
