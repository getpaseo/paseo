import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";

export interface CreateAgentCaller {
  id: string;
  cwd: string;
  workspaceId?: string;
}

/** The agent on whose behalf something is created, as far as background inheritance goes. */
export interface BackgroundCaller {
  background?: boolean;
}

/** Omitted, an agent inherits its caller agent's own background; without a caller it is visible. */
export function inheritAgentBackground(
  requested: boolean | undefined,
  caller: BackgroundCaller | null | undefined,
): boolean {
  return requested ?? caller?.background === true;
}

/**
 * Omitted, a new workspace inherits its caller's effective background. A background caller
 * agent decides it here; otherwise `undefined` lets provisioning apply the caller workspace's value.
 */
export function inheritWorkspaceBackground(
  requested: boolean | undefined,
  caller: BackgroundCaller | null | undefined,
): boolean | undefined {
  return requested ?? (caller?.background === true ? true : undefined);
}

export interface CreateAgentPlacement {
  workspaceId: string;
  cwd: string;
}

export interface CreateAgentIntent {
  workspaceId: string;
  cwd: string;
  parentAgentId: string | null;
  labels: Record<string, string>;
}

export async function resolveCreateAgentIntent(input: {
  explicitWorkspaceId?: string;
  caller: CreateAgentCaller | null;
  labels?: Record<string, string>;
  childAgentDefaultLabels?: Record<string, string>;
  resolveWorkspace: (workspaceId: string) => Promise<CreateAgentPlacement>;
  createWorkspace: () => Promise<CreateAgentPlacement>;
  detached?: boolean;
}): Promise<CreateAgentIntent> {
  const detached = input.detached === true;
  const parentAgentId = detached ? null : (input.caller?.id ?? null);
  const placement = await resolvePlacement(input);
  const labels: Record<string, string> = {
    ...input.childAgentDefaultLabels,
    ...input.labels,
    ...(parentAgentId ? { [PARENT_AGENT_ID_LABEL]: parentAgentId } : {}),
  };

  if (detached) {
    delete labels[PARENT_AGENT_ID_LABEL];
    delete labels[PARENT_SERVER_ID_LABEL];
  }

  return { ...placement, parentAgentId, labels };
}

async function resolvePlacement(input: {
  explicitWorkspaceId?: string;
  caller: CreateAgentCaller | null;
  resolveWorkspace: (workspaceId: string) => Promise<CreateAgentPlacement>;
  createWorkspace: () => Promise<CreateAgentPlacement>;
}): Promise<CreateAgentPlacement> {
  if (input.explicitWorkspaceId) {
    return input.resolveWorkspace(input.explicitWorkspaceId);
  }
  if (input.caller) {
    if (!input.caller.workspaceId) {
      throw new Error(`Caller agent ${input.caller.id} has no workspace`);
    }
    return { workspaceId: input.caller.workspaceId, cwd: input.caller.cwd };
  }
  return input.createWorkspace();
}
