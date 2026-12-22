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

const PER_WORKSPACE_SLOTS: WorkspaceDeckSlots = {
  maxMountedWorkspaces: workspaceDeckRetentionLimit,
  deckSlotKey: (workspace) => workspace.key,
};

/** One slot, so its key may not depend on the workspace and it can hold only one. */
const SINGLE_REBOUND_SLOT: WorkspaceDeckSlots = {
  maxMountedWorkspaces: 1,
  deckSlotKey: () => "workspace-deck-slot",
};

type DeckSlotsE2ETestGlobals = typeof globalThis & {
  __PASEO_E2E_SINGLE_WORKSPACE_DECK_SLOT?: unknown;
};

export function resolveWorkspaceDeckSlots(): WorkspaceDeckSlots {
  // Web retains several screens; this lets its browser tests drive the single-screen deck.
  const forcesSingleSlot =
    (globalThis as DeckSlotsE2ETestGlobals).__PASEO_E2E_SINGLE_WORKSPACE_DECK_SLOT === true;
  return forcesSingleSlot || workspaceDeckRetentionLimit === 1
    ? SINGLE_REBOUND_SLOT
    : PER_WORKSPACE_SLOTS;
}
