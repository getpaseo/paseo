/**
 * Where the user is, as plugin commands see it: the active host, its workspace, and the agent the
 * Command Center hands to agent items. The Command Center registration reads the router and the
 * workspace layout and publishes the answer here, or `null` when no host is active. Plugin actions
 * and a plugin's `{ focused: true }` composer read it from here, so they all name the same place
 * and none of them imports the navigation or layout stores.
 */
export interface PluginLocation {
  serverId: string;
  workspaceId: string | null;
  agentId: string | null;
  tabKind?: string | null;
  tabTargetId?: string | null;
  panelId?: string | null;
}

let current: PluginLocation | null = null;
const listeners = new Set<() => void>();

function sameLocation(left: PluginLocation | null, right: PluginLocation | null): boolean {
  const keys = ["serverId", "workspaceId", "agentId", "tabKind", "tabTargetId", "panelId"] as const;
  return keys.every((key) => (left?.[key] ?? null) === (right?.[key] ?? null));
}

export function publishPluginLocation(next: PluginLocation | null): void {
  if (sameLocation(current, next)) return;
  current = next;
  for (const listener of listeners) listener();
}

export function getPluginLocation(): PluginLocation | null {
  return current;
}

export function subscribePluginLocation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
