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
import { hostSupportsFeature } from "@/runtime/host-features";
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
    }
  /** Nothing chosen: the host had no project to offer, or the screen is still resolving one. */
  | { kind: "unset" };

type CreatingPlacement = Exclude<NewWorkspacePlacement, { kind: "unset" }>;
type CreatingClient = Pick<DaemonClient, "createWorkspace" | "getLastServerInfoMessage">;

type WorkspaceDispatchResult = Pick<
  Awaited<ReturnType<DaemonClient["createWorkspace"]>>,
  "workspace" | "agent" | "error"
>;

type WorkspaceSource = CreateWorkspaceRequestOptions["source"];

export interface WorkspaceCreationResult {
  workspace: ReturnType<typeof normalizeWorkspaceDescriptor>;
  agent?: AgentSnapshotPayload;
}

function workspaceSourceFor(placement: CreatingPlacement, serverId: string): WorkspaceSource {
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

/**
 * Creates the workspace on the host and puts it in the store before the screen navigates.
 * `resolveClient` throws while the host is not connected. Only a connected client knows what its
 * host can do, so a host that is still connecting is never reported as one to update.
 */
export async function createNewWorkspace(input: {
  placement: NewWorkspacePlacement;
  dispatch?: (request: CreateWorkspaceRequestOptions) => Promise<WorkspaceDispatchResult>;
  idempotencyKey: string;
  launchTarget: LaunchTarget;
  resolveClient: () => CreatingClient;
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
  messages: { createFailed: string; hostCannotCreateWithNoProject: string; chooseProject: string };
}): Promise<WorkspaceCreationResult> {
  const client = input.resolveClient();
  const { placement } = input;
  // COMPAT(projectlessWorkspaces): added in v0.22.0, remove gate after 2027-06-10.
  const createsWithNoProject = hostSupportsFeature(
    client.getLastServerInfoMessage(),
    "projectlessWorkspaces",
  );
  if (placement.kind !== "project" && !createsWithNoProject) {
    throw new Error(input.messages.hostCannotCreateWithNoProject);
  }
  if (placement.kind === "unset") {
    throw new Error(input.messages.chooseProject);
  }
  const firstAgentContext = buildFirstAgentContext({
    prompt: input.prompt,
    attachments: input.attachments,
  });
  const request: Omit<CreateWorkspaceRequestOptions, "idempotencyKey" | "onEvent"> = {
    agent: input.agent,
    source: workspaceSourceFor(placement, input.serverId),
    ...(firstAgentContext ? { firstAgentContext } : {}),
    ...(Object.keys(input.metadata).length > 0 ? { metadata: { ...input.metadata } } : {}),
  };
  const payload = input.dispatch
    ? await input.dispatch(request)
    : await client.createWorkspace({
        ...request,
        idempotencyKey: draftCreationKey(input.idempotencyKey, {
          request,
          launchTarget: input.launchTarget,
        }),
        onEvent: input.onEvent,
      });
  if (payload.error || !payload.workspace) {
    throw new Error(payload.error ?? input.messages.createFailed);
  }
  const normalizedWorkspace = normalizeWorkspaceDescriptor(payload.workspace);
  const workspaceForInitialMerge = input.withInitialAgent
    ? { ...normalizedWorkspace, status: "running" as const, statusEnteredAt: new Date() }
    : normalizedWorkspace;
  input.mergeWorkspaces(input.serverId, [workspaceForInitialMerge]);
  return { workspace: normalizedWorkspace, agent: payload.agent };
}
