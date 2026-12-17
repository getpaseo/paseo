/** What identifies an issue or change request across the composer: its kind, its number, and its repository. */
export interface ForgeItemIdentity {
  kind: string;
  number: number;
  /** The item's forge; absent means GitHub. */
  forge?: string;
  /** `owner/repo` as the forge spells it; absent for an item of the workspace's own repository. */
  projectPath?: string;
}

/**
 * The key that de-duplicates attachments, remembers removed ones, and keys list rows.
 *
 * An item of the workspace's own repository keeps `kind:number`, the key drafts and queued
 * messages saved before items carried a repository. An item of another repository is
 * `kind:owner/repo#number`, so the same number in two repositories stays two items. Without the
 * workspace's repository, an item's own is ignored: some forges set it on every item, and
 * qualifying those would split one item into two keys.
 */
export function forgeIdentityKey(
  item: ForgeItemIdentity,
  workspaceProjectPath: string | null | undefined,
): string {
  // Only GitHub items name another repository (the daemon looks a pasted link up there). GitLab
  // and Gitea set a repository on every item, spelled in ways a remote may not match (nested
  // groups, a Gitea sub-path, a moved project), so it never takes part in their identity.
  const project =
    (item.forge ?? "github") === "github" ? item.projectPath?.toLowerCase() : undefined;
  if (!project || !workspaceProjectPath || project === workspaceProjectPath.toLowerCase()) {
    return `${item.kind}:${item.number}`;
  }
  return `${item.kind}:${project}#${item.number}`;
}
