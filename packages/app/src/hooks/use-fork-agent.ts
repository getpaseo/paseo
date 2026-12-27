import { useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import type {
  AgentForkContextOptions,
  DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import type { ChatHistoryContextAttachment } from "@/attachments/types";
import type { AssistantForkTarget } from "@/components/assistant-fork-menu";
import type { ToastApi } from "@/components/toast-host";
import type { AgentScreenAgent } from "@/hooks/use-agent-screen-state-machine";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useHostFeature } from "@/runtime/host-features";
import { generateDraftId } from "@/stores/draft-keys";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import {
  buildDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { useWorkspaceDraftSubmissionStore } from "@/stores/workspace-draft-submission-store";
import { toErrorMessage } from "@/utils/error-messages";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import type { WorkspaceDraftTabSetup, WorkspaceTabTarget } from "@/workspace-tabs/model";

/**
 * The subset of an agent record that a fork needs in order to seed the new
 * draft. Kept structural so both `AgentScreenAgent` (the agent-stream view's
 * live context) and the session store's `Agent` record satisfy it without a
 * projection step.
 */
export type ForkAgentSource = Pick<
  AgentScreenAgent,
  | "provider"
  | "cwd"
  | "currentModeId"
  | "model"
  | "thinkingOptionId"
  | "runtimeInfo"
  | "options"
  | "projectPlacement"
>;

/**
 * Boundary marking where the forked context should stop: the completed turn
 * whose fork menu the user opened. The turn footer only offers forking once a
 * turn has completed, so the UI always pins one. Omitting it makes
 * `buildAgentForkContextAttachment` walk back from the newest timeline row.
 */
export type ForkAgentBoundary = Pick<
  AgentForkContextOptions,
  "boundaryCursor" | "boundaryMessageId"
>;

export interface ForkAgentRequest {
  agentId: string;
  agent: ForkAgentSource;
  workspaceId?: string;
  target: AssistantForkTarget;
  boundary?: ForkAgentBoundary;
}

export interface UseForkAgentInput {
  serverId: string;
  toast?: ToastApi | null;
  /** Read-only surfaces (provider subagent panes) must never fork. */
  readOnly?: boolean;
}

type ForkContextPayload = Awaited<ReturnType<DaemonClient["buildAgentForkContext"]>>;
type InheritedForkItem = NonNullable<ChatHistoryContextAttachment["inherited"]>["items"][number];

function isInheritedForkItem(
  item: NonNullable<ForkContextPayload["inheritedItems"]>[number],
): item is InheritedForkItem {
  return item.type === "user_message" || item.type === "assistant_message";
}

/**
 * The fork draft's chat_history attachment. When the host copies the forked messages into the new
 * agent's timeline, the attachment names its source so the daemon can, and carries the messages
 * so the draft shows them inline; the model still receives the attachment's text.
 */
export function buildChatHistoryAttachment(input: {
  draftId: string;
  serverId: string;
  agentId: string;
  payload: ForkContextPayload;
  missingAttachmentMessage: string;
  /** The host advertises `agentForkInheritedHistory`. */
  hostCopiesHistory: boolean;
}): ChatHistoryContextAttachment {
  if (!input.payload.attachment) {
    throw new Error(input.missingAttachmentMessage);
  }
  const inheritedItems: InheritedForkItem[] = [];
  const inheritedTimestamps: string[] = [];
  const payloadTimestamps = input.payload.inheritedTimestamps;
  for (const [index, item] of (input.payload.inheritedItems ?? []).entries()) {
    if (!isInheritedForkItem(item)) continue;
    inheritedItems.push(item);
    const timestamp = payloadTimestamps?.[index];
    if (timestamp) inheritedTimestamps.push(timestamp);
  }
  const timestampsComplete = inheritedTimestamps.length === inheritedItems.length;
  const inheritedCursor = input.payload.inheritedCursor;
  const inherited = input.hostCopiesHistory && inheritedCursor && inheritedItems.length > 0;
  return {
    kind: "chat_history",
    id: `chat_history:${input.draftId}`,
    attachment: inherited
      ? {
          ...input.payload.attachment,
          forkSource: { agentId: input.agentId, cursor: inheritedCursor },
        }
      : input.payload.attachment,
    ...(inherited
      ? {
          inherited: {
            items: inheritedItems,
            ...(timestampsComplete ? { timestamps: inheritedTimestamps } : {}),
            forkedAt: new Date().toISOString(),
          },
        }
      : {}),
    source: {
      serverId: input.serverId,
      agentId: input.agentId,
      boundaryMessageId: input.payload.boundaryMessageId,
      boundaryCursor: input.payload.boundaryCursor,
      itemCount: input.payload.itemCount,
    },
  };
}

function buildForkDraftSetup(agent: ForkAgentSource): WorkspaceDraftTabSetup | undefined {
  if (!agent.provider) {
    return undefined;
  }

  return {
    provider: agent.provider,
    cwd: agent.cwd,
    modeId: agent.currentModeId ?? agent.runtimeInfo?.modeId ?? null,
    model: agent.model ?? agent.runtimeInfo?.model ?? null,
    thinkingOptionId: agent.thinkingOptionId ?? agent.runtimeInfo?.thinkingOptionId ?? null,
    providerOptions: { ...agent.options },
  };
}

/**
 * Where a fork into a new workspace starts. An agent whose workspace belongs to no project forks
 * into New workspace with no project, never into a project made from its directory.
 */
export function resolveForkNewWorkspace(input: {
  serverId: string;
  agent: ForkAgentSource;
  draftId: string;
  /** The host can create a workspace with no project. */
  hostCreatesWithNoProject: boolean;
}): { sourceDirectory: string | undefined; route: ReturnType<typeof buildNewWorkspaceRoute> } {
  const { agent } = input;
  // The fork starts where the agent is: with no project when its workspace has none.
  if (agent.projectPlacement === null) {
    return {
      sourceDirectory: undefined,
      route: buildNewWorkspaceRoute({
        serverId: input.serverId,
        draftId: input.draftId,
        noProject: input.hostCreatesWithNoProject,
      }),
    };
  }
  const sourceDirectory =
    agent.projectPlacement?.checkout?.cwd?.trim() || agent.cwd.trim() || undefined;
  return {
    sourceDirectory,
    route: buildNewWorkspaceRoute({
      serverId: input.serverId,
      sourceDirectory,
      displayName: agent.projectPlacement?.projectName,
      projectId: agent.projectPlacement?.projectKey,
      draftId: input.draftId,
    }),
  };
}

function buildForkDraftTabTarget(
  setup: WorkspaceDraftTabSetup | undefined,
  draftId: string,
): WorkspaceTabTarget {
  return setup ? { kind: "draft", draftId, setup } : { kind: "draft", draftId };
}

/**
 * Fork driver behind the completed turn's footer fork menu, which supplies a
 * boundary pinned to that turn. The in-flight turn has no fork menu.
 */
export function useForkAgent(
  input: UseForkAgentInput,
): (request: ForkAgentRequest) => Promise<void> {
  const { serverId, toast, readOnly = false } = input;
  const { t } = useTranslation();
  const router = useRouter();
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const supportsAgentForkContext = useHostFeature(serverId, "agentForkContext") && !readOnly;
  // COMPAT(agentForkInheritedHistory): added after v0.22.2, remove gate after 2027-06-27.
  const hostCopiesHistory = useHostFeature(serverId, "agentForkInheritedHistory");
  // COMPAT(projectlessWorkspaces): added in v0.22.0, remove gate after 2027-06-10.
  const hostCreatesWithNoProject = useHostFeature(serverId, "projectlessWorkspaces");

  return useStableEvent(async ({ agentId, agent, workspaceId, target, boundary }) => {
    try {
      if (!supportsAgentForkContext) {
        toast?.error(t("message.actions.forkUnavailable"));
        return;
      }
      if (!client) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      const draftSetup = buildForkDraftSetup(agent);
      const prepareForkDraft = async () => {
        const draftId = generateDraftId();
        const payload = await client.buildAgentForkContext(agentId, boundary);
        const attachment = buildChatHistoryAttachment({
          draftId,
          serverId,
          agentId,
          payload,
          missingAttachmentMessage: t("message.actions.forkFailed"),
          hostCopiesHistory,
        });
        useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
          scopeKey: buildDraftWorkspaceAttachmentScopeKey(draftId),
          attachments: [attachment],
        });
        return draftId;
      };

      if (target === "tab") {
        if (!workspaceId) {
          throw new Error(t("message.actions.forkMissingWorkspace"));
        }
        const draftId = await prepareForkDraft();
        navigateToWorkspace({
          serverId,
          workspaceId,
          target: buildForkDraftTabTarget(draftSetup, draftId),
        });
        return;
      }

      const draftId = await prepareForkDraft();
      const fork = resolveForkNewWorkspace({
        serverId,
        agent,
        draftId,
        hostCreatesWithNoProject,
      });
      if (draftSetup) {
        useWorkspaceDraftSubmissionStore.getState().setDraftSetup({
          draftId,
          setup: draftSetup,
          sourceDirectory: fork.sourceDirectory,
        });
      }
      router.push(fork.route);
    } catch (error) {
      toast?.error(toErrorMessage(error) || t("message.actions.forkFailed"));
    }
  });
}
