/**
 * The agent a mounted composer is showing. State held under this key is dropped when it changes,
 * so every part of the composer has to agree on it.
 */
export function buildComposerTargetKey(
  serverId: string | undefined,
  agentId: string | undefined,
): string {
  return `${serverId}:${agentId}`;
}
