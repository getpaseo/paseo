import { workspaceDeckRetentionLimit } from "@/constants/resource-budget";
import type { WorkspaceRef } from "@/workspace/ref";

/**
 * How the deck assigns mounted screens to workspaces.
 *
 * A slot whose key does not change is rebound to the next workspace in place: the screen's chrome
 * stays mounted. So inside `WorkspaceScreen`, anything holding state that belongs to one workspace
 * is keyed by `workspace.key`, or records which workspace (or host) its state is for.
 */
export interface WorkspaceDeckSlots {
  maxMountedWorkspaces: number;
  deckSlotKey: (workspace: WorkspaceRef) => string;
}

/** One slot, so its key may not depend on the workspace and it can hold only one. */
const SINGLE_REBOUND_SLOT: WorkspaceDeckSlots = {
  maxMountedWorkspaces: 1,
  deckSlotKey: () => "workspace-deck-slot",
};

export function workspaceDeckSlotsFor(retentionLimit: number): WorkspaceDeckSlots {
  // A platform that keeps one workspace mounted rebinds its screen, so the header stays on screen.
  // Removing this line goes back to a new screen for each workspace.
  if (retentionLimit === 1) return SINGLE_REBOUND_SLOT;
  return { maxMountedWorkspaces: retentionLimit, deckSlotKey: (workspace) => workspace.key };
}

type DeckSlotsE2ETestGlobals = typeof globalThis & {
  __PASEO_E2E_SINGLE_WORKSPACE_DECK_SLOT?: unknown;
};

export function resolveWorkspaceDeckSlots(): WorkspaceDeckSlots {
  const singleSlot = (globalThis as DeckSlotsE2ETestGlobals).__PASEO_E2E_SINGLE_WORKSPACE_DECK_SLOT;
  return singleSlot === true
    ? SINGLE_REBOUND_SLOT
    : workspaceDeckSlotsFor(workspaceDeckRetentionLimit);
}
