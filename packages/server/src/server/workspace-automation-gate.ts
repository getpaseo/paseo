import {
  type AsyncPathVariantResolver,
  createAsyncPathVariantResolver,
  createPathEquivalenceMatcher,
} from "../utils/path.js";
import { setPaseoWorktreeUntrustedSource } from "../utils/worktree-metadata.js";
import type { WorkspaceRegistry } from "./workspace-registry.js";

export interface UntrustedWorkspaceSource {
  kind: "change_request";
  forge: string;
  number: number;
  headRepository: string;
}

export function formatWorkspaceAutomationBlockedMessage(source: UntrustedWorkspaceSource): string {
  const changeRequestNoun = source.forge === "gitlab" ? "MR" : "PR";
  return `Scripts are blocked for ${changeRequestNoun} #${source.number} from ${source.headRepository}. Run setup to allow them.`;
}

export class WorkspaceAutomationBlockedError extends Error {
  constructor(readonly source: UntrustedWorkspaceSource) {
    super(formatWorkspaceAutomationBlockedMessage(source));
    this.name = "WorkspaceAutomationBlockedError";
  }
}

export function assertWorkspaceAutomationAllowed(
  source: UntrustedWorkspaceSource | undefined,
): void {
  if (source) throw new WorkspaceAutomationBlockedError(source);
}

export async function assertWorkspaceAutomationAllowedForWorkspace(
  registry: Pick<WorkspaceRegistry, "get">,
  workspaceId: string,
): Promise<void> {
  const workspace = await registry.get(workspaceId);
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
  assertWorkspaceAutomationAllowed(workspace.untrustedSource);
}

export async function isCheckoutUntrusted({
  registry,
  checkoutPath,
  resolver = createAsyncPathVariantResolver(),
}: {
  registry: Pick<WorkspaceRegistry, "listAll">;
  checkoutPath: string;
  resolver?: AsyncPathVariantResolver;
}): Promise<boolean> {
  const paths = new Set<string>();
  const matches = createPathEquivalenceMatcher(checkoutPath);
  for (const workspace of await registry.listAll()) {
    if (!workspace.untrustedSource) continue;
    const path = workspace.worktreeRoot ?? workspace.cwd;
    if (matches(path)) return true;
    paths.add(path);
  }
  for (const path of paths) {
    if (await resolver.matches(checkoutPath, path)) return true;
  }
  return false;
}

export async function clearWorkspaceAutomationBlock(
  registry: Pick<WorkspaceRegistry, "update" | "listAll">,
  workspaceId: string,
  options?: { checkoutPath?: string | null },
): Promise<boolean> {
  const allWorkspaces = await registry.listAll();
  const target = allWorkspaces.find((record) => record.workspaceId === workspaceId);
  if (!target) throw new Error(`Workspace not found: ${workspaceId}`);
  const checkoutPath = options?.checkoutPath ?? target.worktreeRoot ?? target.cwd;
  const resolver = createAsyncPathVariantResolver();
  const blocked = allWorkspaces.filter((record) => record.untrustedSource);
  const affected = await resolver.filterMatching({
    items: blocked,
    target: checkoutPath,
    select: (record) =>
      record.workspaceId === workspaceId ? checkoutPath : (record.worktreeRoot ?? record.cwd),
  });
  // Finish all reads before clearing either source of approval state.
  let cleared = await setPaseoWorktreeUntrustedSource(checkoutPath, null);
  const timestamp = new Date().toISOString();
  for (const candidate of affected) {
    await registry.update(candidate.workspaceId, (record) => {
      if (!record.untrustedSource) return record;
      cleared = true;
      const { untrustedSource: _removed, ...trusted } = record;
      return { ...trusted, updatedAt: timestamp };
    });
  }
  return cleared;
}
