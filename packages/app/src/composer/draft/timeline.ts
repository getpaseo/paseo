import { useMemo } from "react";
import type { AgentCapabilityFlags, AgentProvider } from "@getpaseo/protocol/agent-types";
import type { ChatHistoryContextAttachment } from "@/attachments/types";
import {
  isInheritedForkHistory,
  isSentInheritedForkHistory,
} from "@/attachments/workspace-attachment-utils";
import {
  buildDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import type { PendingMessageSubmission } from "@/composer/submission/model";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import { type PendingCreateAttempt, useCreateFlowStore } from "@/stores/create-flow-store";
import { useWorkspaceFields } from "@/stores/session-store-hooks";
import {
  resolveTurnPresentation,
  TURN_LIVENESS_IDLE,
  type TurnPresentation,
} from "@/timeline/turn-liveness";
import {
  createUserMessage,
  reduceStreamUpdate,
  type ProviderSwitchItem,
  type StreamItem,
} from "@/types/stream";
import type { WorkspaceDraftTabSetup } from "@/workspace-tabs/model";
import { resolveDraftWorkingDirectory } from "@/composer/draft/workspace-tab-core";

export const DRAFT_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: false,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
};

export interface DraftConversation {
  tabId: string;
  workspaceId: string;
  draftId: string;
  setup?: WorkspaceDraftTabSetup;
}

/** The timeline a draft shows while its first prompt creates the agent. */
export interface DraftTimeline {
  agent: AgentScreenAgent;
  streamItems: StreamItem[];
  pendingMessageSubmissions: readonly PendingMessageSubmission[];
  turnPresentation: TurnPresentation;
  /** A fork's copied messages belong to an agent that does not exist yet: nothing acts on them. */
  readOnly?: boolean;
}

const EMPTY_STREAM_ITEMS: StreamItem[] = [];

/**
 * The sent prompt, pending, with the turn working. The created agent's timeline carries the same
 * row (same client message id), so the handoff only changes who owns it.
 *
 * A fork's draft shows the messages its agent will start with, closed by the fork marker, before
 * anything is sent: the created agent's timeline then carries the same rows.
 */
export function resolveDraftTimeline(input: {
  pending: PendingCreateAttempt | undefined;
  serverId: string;
  tabId: string;
  cwd: string | null;
  forkPreview?: readonly StreamItem[];
}): DraftTimeline | null {
  const { serverId, tabId, cwd } = input;
  const forkPreview = input.forkPreview ?? EMPTY_STREAM_ITEMS;
  const pending =
    input.pending && input.pending.serverId === serverId && input.pending.lifecycle !== "abandoned"
      ? input.pending
      : undefined;
  if (!cwd || (!pending && forkPreview.length === 0)) {
    return null;
  }
  if (!pending) {
    return {
      agent: { serverId, id: tabId, status: "idle", cwd, capabilities: DRAFT_CAPABILITIES },
      streamItems: [...forkPreview],
      pendingMessageSubmissions: [],
      turnPresentation: resolveTurnPresentation(TURN_LIVENESS_IDLE, false),
      readOnly: true,
    };
  }
  const hasContent =
    pending.text.length > 0 ||
    (pending.images?.length ?? 0) > 0 ||
    (pending.attachments ?? []).some((attachment) => !isSentInheritedForkHistory(attachment));
  const prompt = hasContent
    ? [
        createUserMessage({
          clientMessageId: pending.clientMessageId,
          text: pending.text,
          timestamp: new Date(pending.timestamp),
          images: pending.images,
          attachments: pending.attachments,
        }),
      ]
    : EMPTY_STREAM_ITEMS;
  return {
    agent: { serverId, id: tabId, status: "running", cwd, capabilities: DRAFT_CAPABILITIES },
    streamItems: forkPreview.length > 0 ? [...forkPreview, ...prompt] : prompt,
    pendingMessageSubmissions: [{ clientMessageId: pending.clientMessageId }],
    turnPresentation: resolveTurnPresentation(TURN_LIVENESS_IDLE, true),
    ...(forkPreview.length > 0 ? { readOnly: true } : {}),
  };
}

/**
 * The rows a fork's draft shows for the messages its agent starts with: the copied messages,
 * then the fork marker, as the created agent's timeline will show them.
 */
export function buildForkPreviewStreamItems(input: {
  draftId: string;
  attachment: ChatHistoryContextAttachment | undefined;
  provider: AgentProvider;
}): StreamItem[] {
  const { attachment, provider } = input;
  if (!attachment?.inherited) return EMPTY_STREAM_ITEMS;
  const { forkedAt, timestamps } = attachment.inherited;
  const timestamp = new Date(forkedAt);
  let items: StreamItem[] = [];
  for (const [index, item] of attachment.inherited.items.entries()) {
    // Each message keeps its own time, so the preview's turn timing matches the copy's.
    const itemTimestamp = timestamps?.[index] ? new Date(timestamps[index]) : timestamp;
    items = reduceStreamUpdate(items, { type: "timeline", provider, item }, itemTimestamp);
  }
  const marker: ProviderSwitchItem = {
    kind: "provider_switch",
    id: `fork-preview:${input.draftId}`,
    timestamp,
    fromProvider: provider,
    toProvider: provider,
    fork: { sourceAgentId: attachment.source.agentId },
  };
  return [...items, marker];
}

/** The fork preview rows of the draft whose context attachments are scoped to `draftId`. */
export function useForkPreviewStreamItems(input: {
  draftId: string | null | undefined;
  provider: AgentProvider | null | undefined;
}): StreamItem[] {
  const draftId = input.draftId?.trim() ?? "";
  const provider = input.provider ?? "";
  const forkHistory = useWorkspaceAttachmentsStore((state) =>
    draftId
      ? state.attachmentsByScope[buildDraftWorkspaceAttachmentScopeKey(draftId)]?.find(
          isInheritedForkHistory,
        )
      : undefined,
  );
  return useMemo(
    () => buildForkPreviewStreamItems({ draftId, attachment: forkHistory, provider }),
    [draftId, forkHistory, provider],
  );
}

export function useDraftTimeline(input: {
  serverId: string;
  draft: DraftConversation | null;
}): DraftTimeline | null {
  const { serverId, draft } = input;
  const pending = useCreateFlowStore((state) =>
    draft ? state.pendingByDraftId[draft.draftId] : undefined,
  );
  const forkPreview = useForkPreviewStreamItems({
    draftId: draft?.draftId,
    provider: draft?.setup?.provider,
  });
  const workspaceDirectory = useWorkspaceFields(
    serverId,
    draft?.workspaceId ?? null,
    (workspace) => workspace.workspaceDirectory,
  );
  const cwd = draft
    ? resolveDraftWorkingDirectory({
        workspaceDirectory: workspaceDirectory || null,
        initialSetup: draft.setup ?? null,
      })
    : null;
  const tabId = draft?.tabId ?? "";
  return useMemo(
    () => resolveDraftTimeline({ pending, serverId, tabId, cwd, forkPreview }),
    [cwd, forkPreview, pending, serverId, tabId],
  );
}
