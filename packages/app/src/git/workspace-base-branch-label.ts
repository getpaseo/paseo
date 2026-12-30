/**
 * How the Changes toolbar names a worktree's base. Origin's branches drop the "origin/" prefix, so
 * a local base is marked "(local)" whenever the checkout has origin; otherwise a base pinned to
 * local `main` reads the same as `origin/main`. Other remotes keep their name.
 */
export function workspaceBaseBranchLabel(
  baseRef: string,
  checkout: { hasRemote: boolean },
): string {
  if (baseRef.startsWith("refs/heads/")) {
    const name = baseRef.slice("refs/heads/".length);
    return checkout.hasRemote ? `${name} (local)` : name;
  }
  const name = baseRef.startsWith("refs/remotes/")
    ? baseRef.slice("refs/remotes/".length)
    : baseRef;
  return name.startsWith("origin/") ? name.slice("origin/".length) : name;
}
