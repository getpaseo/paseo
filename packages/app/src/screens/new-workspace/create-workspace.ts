import type {
  CreateWorkspaceRequestOptions,
  DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type {
  AgentAttachment,
  AgentSnapshotPayload,
  CreationSnapshot,
} from "@getpaseo/protocol/messages";
import { draftCreationKey } from "@/composer/draft/creation-key";
import type { LaunchTarget } from "@/new-workspace-launch/target";
import { getHostProjectId, type HostProjectListItem } from "@/projects/host-projects";
import { normalizeWorkspaceDescriptor } from "@/stores/session-store";
import { startsNewBranch, type PickerCheckoutRequest } from "../new-workspace-picker-item";

/** Where the new workspace is created. */
export type NewWorkspacePlacement =
  /** A directory of its own that the host creates. */
  | { kind: "no-project" }
  | {
      kind: "project";
      project: HostProjectListItem;
      isolation: "local" | "worktree";
      sourceDirectory: string;
      worktreeSlug: string;
      checkoutRequest: PickerCheckoutRequest | undefined;
      /** Names the new branch of a worktree cut from a branch. */
      branchName: string | null;
    };

type WorkspaceSource = CreateWorkspaceRequestOptions["source"];

export interface WorkspaceCreationResult {
  workspace: ReturnType<typeof normalizeWorkspaceDescriptor>;
  agent?: AgentSnapshotPayload;
}

function workspaceSourceFor(placement: NewWorkspacePlacement, serverId: string): WorkspaceSource {
  if (placement.kind === "no-project") {
    return { kind: "managed_directory" };
  }
  const projectId = getHostProjectId(placement.project, serverId);
  if (!projectId) throw new Error("Project is not available on the selected host");
  if (placement.isolation === "local") {
    return { kind: "directory", path: placement.sourceDirectory, projectId };
  }
  return {
    kind: "worktree",
    cwd: placement.sourceDirectory,
    projectId,
    worktreeSlug: placement.worktreeSlug,
    ...placement.checkoutRequest,
    ...(placement.branchName && startsNewBranch(placement.checkoutRequest)
      ? { branchName: placement.branchName }
      : {}),
  };
}

function buildFirstAgentContext(input: {
  prompt: string;
  attachments: AgentAttachment[];
}): { prompt?: string; attachments?: AgentAttachment[] } | undefined {
  const trimmedPrompt = input.prompt.trim();
  if (!trimmedPrompt && input.attachments.length === 0) {
    return undefined;
  }

  return {
    ...(trimmedPrompt ? { prompt: trimmedPrompt } : {}),
    attachments: input.attachments,
  };
}

/** Creates the workspace on the host and puts it in the store before the screen navigates. */
export async function createNewWorkspace(input: {
  placement: NewWorkspacePlacement;
  idempotencyKey: string;
  launchTarget: LaunchTarget;
  client: Pick<DaemonClient, "createWorkspace">;
  /** Stored on the created workspace. */
  metadata: Readonly<Record<string, JsonValue>>;
  withInitialAgent: boolean;
  agent?: CreateWorkspaceRequestOptions["agent"];
  onEvent?: (snapshot: CreationSnapshot) => void;
  prompt: string;
  attachments: AgentAttachment[];
  mergeWorkspaces: (
    serverId: string,
    workspaces: ReturnType<typeof normalizeWorkspaceDescriptor>[],
  ) => void;
  serverId: string;
  createFailedMessage: string;
}): Promise<WorkspaceCreationResult> {
  const firstAgentContext = buildFirstAgentContext({
    prompt: input.prompt,
    attachments: input.attachments,
  });
  const request: Omit<CreateWorkspaceRequestOptions, "idempotencyKey" | "onEvent"> = {
    agent: input.agent,
    source: workspaceSourceFor(input.placement, input.serverId),
    ...(firstAgentContext ? { firstAgentContext } : {}),
    ...(Object.keys(input.metadata).length > 0 ? { metadata: { ...input.metadata } } : {}),
  };
  const payload = await input.client.createWorkspace({
    ...request,
    idempotencyKey: draftCreationKey(input.idempotencyKey, {
      request,
      launchTarget: input.launchTarget,
    }),
    onEvent: input.onEvent,
  });
  if (payload.error || !payload.workspace) {
    throw new Error(payload.error ?? input.createFailedMessage);
  }
  const normalizedWorkspace = normalizeWorkspaceDescriptor(payload.workspace);
  const workspaceForInitialMerge = input.withInitialAgent
    ? { ...normalizedWorkspace, status: "running" as const, statusEnteredAt: new Date() }
    : normalizedWorkspace;
  input.mergeWorkspaces(input.serverId, [workspaceForInitialMerge]);
  return { workspace: normalizedWorkspace, agent: payload.agent };
}
