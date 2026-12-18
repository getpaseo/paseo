import type { AgentSessionConfig } from "@getpaseo/protocol/agent-types";
import type {
  AgentSnapshotPayload,
  CreateAgentRequestMessage,
  CreationSnapshot,
} from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { prepareImageAttachmentsForSend } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";

export interface WorkspaceDraftAgentRequest {
  workspaceId: string;
  config: AgentSessionConfig;
  text: string;
  clientMessageId: string;
  images?: AttachmentMetadata[];
  attachments?: CreateAgentRequestMessage["attachments"];
}

export interface AgentCreation {
  /** The agent once the host has registered it. Its provider may still be starting. */
  ready: Promise<AgentSnapshotPayload>;
  /** The whole creation, the start of the initial prompt included. */
  result: Promise<AgentSnapshotPayload>;
}

const AGENT_REGISTERED_PHASES: ReadonlySet<CreationSnapshot["phase"]> = new Set([
  "agent_ready",
  "prompt_started",
  "completed",
]);

/**
 * The host answers a create only after the initial prompt has started, and starting it waits for
 * the provider's process: seconds on a cold Claude session. The agent exists well before that,
 * at `agent_ready`, so a draft can hand over to it then. A host without creation events settles
 * `ready` with the result. The agent shows a first prompt that failed to start; `result` rejects
 * after `ready` only when the host lost track of it (see `recoverInitialPrompt`).
 */
export function trackAgentCreation(
  start: (onEvent: (snapshot: CreationSnapshot) => void) => Promise<AgentSnapshotPayload>,
): AgentCreation {
  let settleReady!: (agent: AgentSnapshotPayload) => void;
  let failReady!: (error: unknown) => void;
  const ready = new Promise<AgentSnapshotPayload>((resolve, reject) => {
    settleReady = resolve;
    failReady = reject;
  });
  // Nothing awaits `ready` when creation fails before a draft tab mounts to take it over.
  ready.catch(() => undefined);
  const result = start((snapshot) => {
    if (snapshot.agent && AGENT_REGISTERED_PHASES.has(snapshot.phase)) settleReady(snapshot.agent);
  });
  result.then(settleReady, failReady);
  return { ready, result };
}

/**
 * Shared by the workspace draft tab and by the new-workspace screen when it finishes creation
 * after the user has already navigated away and no draft tab will ever mount.
 */
export async function requestWorkspaceDraftAgent(
  client: DaemonClient,
  request: WorkspaceDraftAgentRequest,
): Promise<AgentSnapshotPayload> {
  const imagePayload = await prepareImageAttachmentsForSend({ client, images: request.images });
  const mergedAttachments = [...(request.attachments ?? []), ...(imagePayload.attachments ?? [])];
  return await client.createAgent({
    config: request.config,
    workspaceId: request.workspaceId,
    clientMessageId: request.clientMessageId,
    ...(request.text ? { initialPrompt: request.text } : {}),
    ...(imagePayload.images ? { images: imagePayload.images } : {}),
    ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
  });
}
