import type { WorkspaceLabelProjection } from "@/workspace-labels";
import { workspaceLabelKey } from "@getpaseo/protocol/workspace-labels";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { SIDEBAR_UNLABELLED_LABEL_KEY, type SidebarLabelFilter } from "@/stores/sidebar-view-store";

const LABEL_CLASSIFICATION_CACHE_THRESHOLD = 32;
const LABEL_CLASSIFICATION_CACHE_MAX_SIZE = 1024;
const LABEL_EMPTY = 0;
const LABEL_UNMATCHED = 1;
const LABEL_MATCHED = 2;

function hasNonWhitespace(name: string): boolean {
  const len = name.length;
  for (let i = 0; i < len; i++) {
    const code = name.charCodeAt(i);
    if (code === 32 || (code >= 9 && code <= 13)) continue;
    if (code < 128) return true;
    return name.trim().length > 0;
  }
  return false;
}

function fastWorkspaceLabelKey(name: string): string {
  const len = name.length;
  if (len === 0) return "";
  let hasUpper = false;
  for (let i = 0; i < len; i++) {
    const code = name.charCodeAt(i);
    if (code <= 32 || code >= 127) {
      return workspaceLabelKey(name);
    }
    if (code >= 65 && code <= 90) {
      hasUpper = true;
    }
  }
  return hasUpper ? name.toLowerCase() : name;
}

interface ParsedLabelFilter {
  wantUnlabelled: boolean;
  singleSelected: string | null;
  selectedSet: Set<string> | null;
}

function parseLabelFilter(labels: readonly string[]): ParsedLabelFilter {
  let wantUnlabelled = false;
  let singleSelected: string | null = null;
  let selectedSet: Set<string> | null = null;

  for (let i = 0; i < labels.length; i++) {
    const key = labels[i];
    if (key === SIDEBAR_UNLABELLED_LABEL_KEY) {
      wantUnlabelled = true;
    } else if (selectedSet !== null) {
      selectedSet.add(key);
    } else if (singleSelected === null) {
      singleSelected = key;
    } else if (key !== singleSelected) {
      selectedSet = new Set<string>();
      selectedSet.add(singleSelected);
      selectedSet.add(key);
    }
  }

  return { wantUnlabelled, singleSelected, selectedSet };
}

function hasAnyRealLabel(workspaceLabels: readonly string[] | undefined): boolean {
  if (!workspaceLabels || workspaceLabels.length === 0) return false;
  for (let i = 0; i < workspaceLabels.length; i++) {
    if (hasNonWhitespace(workspaceLabels[i])) return true;
  }
  return false;
}

function filterUnlabelledWorkspaces(
  workspaces: readonly SidebarWorkspaceEntry[],
): SidebarWorkspaceEntry[] {
  const result: SidebarWorkspaceEntry[] = [];
  for (let i = 0; i < workspaces.length; i++) {
    const workspace = workspaces[i];
    if (!hasAnyRealLabel(workspace.labels)) {
      result.push(workspace);
    }
  }
  return result;
}

function classifyLabel(
  raw: string,
  singleSelected: string,
  selectedSet: Set<string> | null,
  cache: Map<string, number> | null,
): number {
  const cached = cache !== null ? cache.get(raw) : undefined;
  if (cached !== undefined) return cached;

  const key = fastWorkspaceLabelKey(raw);
  let state: number;
  if (key.length === 0) {
    state = LABEL_EMPTY;
  } else if (selectedSet !== null ? selectedSet.has(key) : key === singleSelected) {
    state = LABEL_MATCHED;
  } else {
    state = LABEL_UNMATCHED;
  }

  if (cache !== null && cache.size < LABEL_CLASSIFICATION_CACHE_MAX_SIZE) {
    cache.set(raw, state);
  }
  return state;
}

/**
 * Applies the Labels page's selection to the sidebar.
 *
 * `Unlabelled` is a row like any other, so it is a key in the same list rather than a boolean
 * beside it; the only thing that makes it special is what the key asks of a workspace.
 * Selecting several labels includes workspaces carrying any of them.
 */
export function filterWorkspacesByLabels(
  input: { workspaces: readonly SidebarWorkspaceEntry[] } & SidebarLabelFilter,
): SidebarWorkspaceEntry[] {
  const { workspaces, labels } = input;
  if (labels.length === 0) return [...workspaces];

  const { wantUnlabelled, singleSelected, selectedSet } = parseLabelFilter(labels);

  // Whitespace-only names normalize away, so carrying no non-whitespace label is exact "Unlabelled".
  if (singleSelected === null) {
    return filterUnlabelledWorkspaces(workspaces);
  }

  const workspaceCount = workspaces.length;
  const result: SidebarWorkspaceEntry[] = [];
  const cache =
    workspaceCount >= LABEL_CLASSIFICATION_CACHE_THRESHOLD ? new Map<string, number>() : null;

  for (let i = 0; i < workspaceCount; i++) {
    const workspace = workspaces[i];
    const workspaceLabels = workspace.labels;
    if (!workspaceLabels || workspaceLabels.length === 0) {
      if (wantUnlabelled) result.push(workspace);
      continue;
    }

    let matched = false;
    let hasRealLabel = false;
    for (let j = 0; j < workspaceLabels.length; j++) {
      const state = classifyLabel(workspaceLabels[j], singleSelected, selectedSet, cache);
      if (state === LABEL_MATCHED) {
        matched = true;
        break;
      }
      if (state === LABEL_UNMATCHED) {
        hasRealLabel = true;
      }
    }

    if (matched || (wantUnlabelled && !hasRealLabel)) {
      result.push(workspace);
    }
  }

  return result;
}

export function resolveActiveLabelFilter(input: {
  filter: SidebarLabelFilter;
  projection: WorkspaceLabelProjection;
  workspaces: Iterable<SidebarWorkspaceEntry>;
}): SidebarLabelFilter {
  const { filter, projection, workspaces } = input;
  if (filter.labels.length === 0) return filter;
  const known = new Set<string>();
  for (const host of projection.hosts) {
    for (const label of host.labels) known.add(workspaceLabelKey(label.name));
  }
  for (const workspace of workspaces) {
    for (const name of workspace.labels ?? []) known.add(workspaceLabelKey(name));
  }
  const labels = filter.labels.filter(
    (key) => key === SIDEBAR_UNLABELLED_LABEL_KEY || known.has(key),
  );
  if (labels.length === filter.labels.length) return filter;
  return labels.length > 0 ? { labels } : EMPTY_LABEL_FILTER;
}

const EMPTY_LABEL_FILTER: SidebarLabelFilter = { labels: [] };
