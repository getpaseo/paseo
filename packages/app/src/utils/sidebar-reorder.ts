import {
  getFallbackProjectViewKeys,
  type ProjectOrderIdentity,
} from "@/projects/workspace-structure";

export function mergeWithRemainder(input: {
  currentOrder: string[];
  reorderedVisibleKeys: string[];
}): string[] {
  const reorderedSet = new Set(input.reorderedVisibleKeys);
  const remainder = input.currentOrder.filter((key) => !reorderedSet.has(key));
  return [...input.reorderedVisibleKeys, ...remainder];
}

export function hasVisibleOrderChanged(input: {
  currentOrder: string[];
  reorderedVisibleKeys: string[];
}): boolean {
  const visibleSet = new Set(input.reorderedVisibleKeys);
  const currentVisible = input.currentOrder.filter((key) => visibleSet.has(key));
  if (currentVisible.length !== input.reorderedVisibleKeys.length) {
    return true;
  }
  return input.reorderedVisibleKeys.some((key, index) => currentVisible[index] !== key);
}

export function prependMissingOrderKeys(input: {
  currentOrder: readonly string[];
  visibleKeys: readonly string[];
}): string[] {
  if (input.visibleKeys.length === 0) {
    return [...input.currentOrder];
  }

  const existingKeys = new Set(input.currentOrder);
  const missingKeys = input.visibleKeys.filter((key) => !existingKeys.has(key));
  if (missingKeys.length === 0) {
    return [...input.currentOrder];
  }

  return [...missingKeys, ...input.currentOrder];
}

function areStringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function isMergedSharedProject(project: ProjectOrderIdentity): boolean {
  return project.projectKey !== null && project.viewKey === project.projectKey;
}

function getOwnedFallbackViewKeys(
  project: ProjectOrderIdentity,
  activeProjectByViewKey: ReadonlyMap<string, ProjectOrderIdentity>,
): string[] {
  const fallbacks = getFallbackProjectViewKeys(project);
  if (fallbacks.length === 0) {
    return fallbacks;
  }
  return fallbacks.filter((fallbackKey) => {
    const activeOwner = activeProjectByViewKey.get(fallbackKey);
    return !activeOwner || activeOwner.projectKey === project.projectKey;
  });
}

function indexActiveProjects(
  projects: readonly ProjectOrderIdentity[],
): Map<string, ProjectOrderIdentity> {
  const activeProjectByViewKey = new Map<string, ProjectOrderIdentity>();
  for (const project of projects) {
    if (!activeProjectByViewKey.has(project.viewKey)) {
      activeProjectByViewKey.set(project.viewKey, project);
    }
  }
  return activeProjectByViewKey;
}

function consolidateMergedProjectPosition(
  order: string[],
  project: ProjectOrderIdentity,
  activeProjectByViewKey: ReadonlyMap<string, ProjectOrderIdentity>,
): void {
  const candidates = [
    project.viewKey,
    ...getOwnedFallbackViewKeys(project, activeProjectByViewKey),
  ];
  let earliest = -1;
  for (const key of candidates) {
    const index = order.indexOf(key);
    if (index >= 0 && (earliest < 0 || index < earliest)) {
      earliest = index;
    }
  }
  if (earliest < 0) return;

  const drop = new Set(candidates);
  order[earliest] = project.viewKey;
  for (let index = order.length - 1; index >= 0; index -= 1) {
    const entry = order[index];
    if (index !== earliest && entry !== undefined && drop.has(entry)) {
      order.splice(index, 1);
    }
  }
}

/**
 * Reconciles a stored project order against visible projects when project view keys
 * transition between a shared `projectKey` and per-host placement keys.
 *
 * - When a project is merged under its shared `projectKey`, it takes the earliest saved
 *   position across its shared key and its own-host placement keys, and only those
 *   own-host placement keys are dropped.
 * - A visible project whose key is not yet in the order enters right after its saved
 *   shared `projectKey` (preserving order among newly split clones), or at the end if
 *   neither key is saved.
 * - Shared `projectKey` entries are never deleted, so filtered or offline hosts keep
 *   their saved positions without cross-host ownership tracking.
 * - Returns `null` when no change is needed.
 */
export function reconcileProjectOrder(input: {
  currentOrder: readonly string[];
  projects: readonly ProjectOrderIdentity[];
}): string[] | null {
  if (input.projects.length === 0) {
    return null;
  }

  const activeProjectByViewKey = indexActiveProjects(input.projects);
  const next = [...input.currentOrder];

  // Pass 1: Consolidate merged projects that already have a saved shared or own-host key.
  for (const project of input.projects) {
    if (isMergedSharedProject(project)) {
      consolidateMergedProjectPosition(next, project, activeProjectByViewKey);
    }
  }

  // Pass 2: Place unseen visible projects right after their shared key, or at the end.
  const placedBehindShared = new Map<string, number>();
  for (const project of input.projects) {
    if (next.includes(project.viewKey)) continue;
    const fallbackKey = !isMergedSharedProject(project)
      ? getOwnedFallbackViewKeys(project, activeProjectByViewKey)[0]
      : undefined;
    const anchorIndex = fallbackKey !== undefined ? next.indexOf(fallbackKey) : -1;
    if (fallbackKey !== undefined && anchorIndex >= 0) {
      const offset = placedBehindShared.get(fallbackKey) ?? 0;
      placedBehindShared.set(fallbackKey, offset + 1);
      next.splice(anchorIndex + 1 + offset, 0, project.viewKey);
    } else {
      next.push(project.viewKey);
    }
  }

  return areStringArraysEqual(next, input.currentOrder) ? null : next;
}

function claimWorkspacesFromFallbacks(input: {
  fallbacks: readonly string[];
  pruneDuplicateOwned: boolean;
  ownedSet: ReadonlySet<string>;
  currentSet: ReadonlySet<string>;
  readOrder: (viewKey: string) => readonly string[];
  writeOrder: (viewKey: string, order: string[]) => void;
}): string[] {
  if (input.ownedSet.size === 0 || input.fallbacks.length === 0) {
    return [];
  }
  const migrated: string[] = [];
  const seenMigrated = new Set<string>();
  for (const fallbackKey of input.fallbacks) {
    const fallbackOrder = input.readOrder(fallbackKey);
    if (fallbackOrder.length === 0) continue;

    const remaining: string[] = [];
    let removedAny = false;
    for (const workspaceKey of fallbackOrder) {
      if (!input.ownedSet.has(workspaceKey)) {
        remaining.push(workspaceKey);
        continue;
      }
      const alreadyInCurrent = input.currentSet.has(workspaceKey);
      if (alreadyInCurrent && !input.pruneDuplicateOwned) {
        remaining.push(workspaceKey);
        continue;
      }
      removedAny = true;
      if (!alreadyInCurrent && !seenMigrated.has(workspaceKey)) {
        seenMigrated.add(workspaceKey);
        migrated.push(workspaceKey);
      }
    }
    if (removedAny) {
      input.writeOrder(fallbackKey, remaining);
    }
  }
  return migrated;
}

export interface WorkspaceOrderReconciliation {
  /** Effective manual workspace order for every visible project view key. */
  orderByProjectViewKey: Map<string, string[]>;
  /** Persisted store writes needed to converge (including cleaned fallback remainders). */
  updates: Array<{ projectViewKey: string; order: string[] }>;
}

/**
 * Single pure operation that computes both the effective manual workspace order for
 * rendering and the minimal persisted updates for reconciliation across view-key
 * transitions. Moves each visible project's workspaces out of its fallback view keys
 * into its active view key and prepends any unseen visible workspaces.
 */
export function reconcileWorkspaceOrders(input: {
  projects: readonly (ProjectOrderIdentity & { workspaceKeys: readonly string[] })[];
  getWorkspaceOrder: (projectViewKey: string) => readonly string[];
}): WorkspaceOrderReconciliation {
  const activeProjectByViewKey = indexActiveProjects(input.projects);

  const originalOrders = new Map<string, readonly string[]>();
  const workingOrders = new Map<string, readonly string[]>();
  const readOrder = (viewKey: string): readonly string[] => {
    const existing = workingOrders.get(viewKey);
    if (existing) return existing;
    const persisted = input.getWorkspaceOrder(viewKey);
    originalOrders.set(viewKey, persisted);
    workingOrders.set(viewKey, persisted);
    return persisted;
  };
  const writeOrder = (viewKey: string, order: string[]) => {
    workingOrders.set(viewKey, order);
  };

  const orderByProjectViewKey = new Map<string, string[]>();
  for (const project of input.projects) {
    const currentOrder = readOrder(project.viewKey);
    const migrated = claimWorkspacesFromFallbacks({
      fallbacks: getOwnedFallbackViewKeys(project, activeProjectByViewKey),
      // Only prune already-present workspaces from own-host placement keys on merge-back;
      // never clobber a shared key's saved order while a split row already has a direct order.
      pruneDuplicateOwned: isMergedSharedProject(project),
      ownedSet: new Set(project.workspaceKeys),
      currentSet: new Set(currentOrder),
      readOrder,
      writeOrder,
    });
    const baseOrder = migrated.length > 0 ? [...currentOrder, ...migrated] : currentOrder;
    const nextOrder = prependMissingOrderKeys({
      currentOrder: baseOrder,
      visibleKeys: project.workspaceKeys,
    });
    writeOrder(project.viewKey, nextOrder);
    orderByProjectViewKey.set(project.viewKey, nextOrder);
  }

  const updates: Array<{ projectViewKey: string; order: string[] }> = [];
  for (const [projectViewKey, nextOrder] of workingOrders) {
    const original = originalOrders.get(projectViewKey) ?? [];
    if (!areStringArraysEqual(nextOrder, original)) {
      updates.push({ projectViewKey, order: [...nextOrder] });
    }
  }
  return { orderByProjectViewKey, updates };
}
