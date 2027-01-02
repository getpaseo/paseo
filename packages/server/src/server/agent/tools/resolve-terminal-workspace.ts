import { homedir } from "node:os";
import { isPathInsideRoot, normalizePathForIdentity } from "../../../utils/path.js";
import type { PersistedWorkspaceRecord } from "../../workspace-registry.js";
import { PaseoToolInputError } from "./types.js";

interface ResolveTerminalWorkspaceInput {
  cwd: string;
  workspaceId?: string;
  activeWorkspaces: readonly PersistedWorkspaceRecord[];
  /** The main checkout when `cwd` is in a linked worktree, otherwise null. */
  readMainRepoRoot: () => Promise<string | null>;
}

/**
 * The open workspace that owns a terminal at `cwd`. A terminal never creates a workspace or a
 * project, so a directory without one clear owner is refused with what the caller can do next.
 */
export async function resolveTerminalWorkspace(
  input: ResolveTerminalWorkspaceInput,
): Promise<string> {
  const { cwd, workspaceId, activeWorkspaces } = input;
  const target = normalizePathForIdentity(cwd);
  const covers = (directory: string) =>
    isPathInsideRoot(normalizePathForIdentity(directory), target);

  if (workspaceId) {
    const requested = activeWorkspaces.find((workspace) => workspace.workspaceId === workspaceId);
    if (!requested) {
      throw new PaseoToolInputError(`Workspace ${workspaceId} is not active or does not exist`);
    }
    if (
      covers(requested.cwd) ||
      (requested.worktreeRoot && covers(requested.worktreeRoot)) ||
      (await findMainCheckoutWorkspaces([requested], input.readMainRepoRoot)).length > 0
    ) {
      return workspaceId;
    }
    throw new PaseoToolInputError(
      `Workspace ${workspaceId} does not cover ${cwd}. Its directory is ${requested.cwd}.`,
    );
  }

  let owners = findNearestWorkspaces(activeWorkspaces, target);
  if (owners.length === 0) {
    owners = await findMainCheckoutWorkspaces(activeWorkspaces, input.readMainRepoRoot);
  }
  // Path-based discovery selects public work. A background workspace needs its explicit ID.
  const choices = owners.filter((workspace) => !workspace.background);
  if (choices.length === 0) {
    throw new PaseoToolInputError(
      `No open workspace covers ${cwd}. Create one with create_workspace, or pass the workspaceId of an existing one.`,
    );
  }
  if (choices.length > 1) {
    const described = choices.map(
      (workspace) =>
        `${workspace.workspaceId} (${workspace.title ?? workspace.displayName}, project ${workspace.projectId ?? "none"})`,
    );
    throw new PaseoToolInputError(
      `Several open workspaces cover ${cwd}: ${described.join(", ")}. Pass workspaceId to choose one.`,
    );
  }
  return choices[0].workspaceId;
}

/** Every workspace at the deepest directory that contains `target`. */
function findNearestWorkspaces(
  workspaces: readonly PersistedWorkspaceRecord[],
  target: string,
): PersistedWorkspaceRecord[] {
  const home = normalizePathForIdentity(homedir());
  let nearest: PersistedWorkspaceRecord[] = [];
  let nearestDirectory = "";
  for (const workspace of workspaces) {
    const directory = normalizePathForIdentity(workspace.cwd);
    if (!isPathInsideRoot(directory, target)) continue;
    // A workspace at the home directory does not own everything beneath it.
    if (directory === home && target !== home) continue;
    if (directory === nearestDirectory) {
      nearest.push(workspace);
    } else if (directory.length > nearestDirectory.length) {
      nearest = [workspace];
      nearestDirectory = directory;
    }
  }
  return nearest;
}

async function findMainCheckoutWorkspaces(
  workspaces: readonly PersistedWorkspaceRecord[],
  readMainRepoRoot: () => Promise<string | null>,
): Promise<PersistedWorkspaceRecord[]> {
  const mainRepoRoot = await readMainRepoRoot();
  if (!mainRepoRoot) return [];
  const mainCheckout = normalizePathForIdentity(mainRepoRoot);
  return workspaces.filter((workspace) => normalizePathForIdentity(workspace.cwd) === mainCheckout);
}
