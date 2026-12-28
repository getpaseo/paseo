import { generateMessageId } from "@/types/stream";

export const NEW_WORKSPACE_DRAFT_KEY = "new-workspace";
// Not under `new-workspace:`, whose other keys are legacy chat drafts.
const NEW_WORKSPACE_TERMINAL_DRAFT_KEY = "new-workspace-terminal";
const WORKSPACE_TAB_DRAFT_PREFIX = "draft:";
const NEW_WORKSPACE_FORK_DRAFT_PREFIX = `${NEW_WORKSPACE_DRAFT_KEY}:draft:`;

export function generateDraftId(): string {
  return `draft_${generateMessageId()}`;
}

export function buildNewWorkspaceDraftKey(draftId?: string): string {
  const explicitDraftId = draftId?.trim();
  if (explicitDraftId) {
    return `${NEW_WORKSPACE_FORK_DRAFT_PREFIX}${explicitDraftId}`;
  }
  return NEW_WORKSPACE_DRAFT_KEY;
}

/** The terminal prompt beside the chat prompt that `buildNewWorkspaceDraftKey` names. */
export function buildNewWorkspaceTerminalDraftKey(draftId?: string): string {
  const explicitDraftId = draftId?.trim();
  return explicitDraftId
    ? `${NEW_WORKSPACE_TERMINAL_DRAFT_KEY}:${explicitDraftId}`
    : NEW_WORKSPACE_TERMINAL_DRAFT_KEY;
}

export function isLegacyNewWorkspaceDraftKey(draftKey: string): boolean {
  return (
    draftKey.startsWith(`${NEW_WORKSPACE_DRAFT_KEY}:`) &&
    !draftKey.startsWith(NEW_WORKSPACE_FORK_DRAFT_PREFIX)
  );
}

export function isWorkspaceTabDraftKey(draftKey: string): boolean {
  return draftKey.startsWith(WORKSPACE_TAB_DRAFT_PREFIX);
}

export function buildDraftStoreKey(input: {
  serverId: string;
  agentId: string;
  draftId?: string | null;
}): string {
  const serverId = input.serverId.trim();
  const explicitDraftId = input.draftId?.trim();
  if (explicitDraftId) {
    return `${WORKSPACE_TAB_DRAFT_PREFIX}${serverId}:${explicitDraftId}`;
  }
  return `agent:${serverId}:${input.agentId.trim()}`;
}
