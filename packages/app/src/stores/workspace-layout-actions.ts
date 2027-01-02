import invariant from "tiny-invariant";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { WorkspaceTab, WorkspaceTabTarget } from "@/workspace-tabs/model";
import { MIN_SPLIT_SIZE } from "@/stores/workspace-layout-constants";
import { panelResourceKey, panelSupportsHost } from "@/panels/panel-manifest";
import { allocateWorkspaceTabId, defaultWorkspaceLayoutIds } from "@/stores/workspace-layout-ids";
import type { WorkspaceLayoutNodeIdPrefix } from "@/stores/workspace-layout-ids";
import {
  buildDeterministicWorkspaceTabId,
  normalizeWorkspaceTabTarget,
  workspaceTabTargetsEqual,
} from "@/workspace-tabs/identity";
import { createNewWorkspaceTab } from "@/workspace-tabs/new-tab";
import {
  resolveTabDepartureSuccessor,
  type PaneTabFocusHistory,
} from "@/stores/workspace-tab-focus-policy";

export interface SplitPane {
  id: string;
  tabIds: string[];
  focusedTabId: string | null;
  hidden?: boolean;
}

export interface SplitGroup {
  id: string;
  direction: "horizontal" | "vertical";
  children: SplitNode[];
  sizes: number[];
}

export type SplitNode = { kind: "pane"; pane: SplitPane } | { kind: "group"; group: SplitGroup };

export interface WorkspaceLayout {
  root: SplitNode;
  focusedPaneId: string | null;
  parentTabIdByTabId?: Record<string, string>;
}

interface SplitPaneInternal extends SplitPane {
  tabs: WorkspaceTab[];
}

interface SplitGroupInternal extends Omit<SplitGroup, "children"> {
  children: SplitNodeInternal[];
}

type SplitNodeInternal =
  | { kind: "pane"; pane: SplitPaneInternal }
  | { kind: "group"; group: SplitGroupInternal };

interface NormalizeSizesInput {
  sizes: number[];
  count: number;
}

interface ReorderTabsForPaneInput {
  pane: SplitPaneInternal;
  tabIds: string[];
}

interface UpdateGroupSizesInTreeInput {
  groupId: string;
  sizes: number[];
}

interface UpdatePaneInTreeInput {
  paneId: string;
  updater: (pane: SplitPaneInternal) => SplitPaneInternal;
}

interface InsertChildIntoGroupInput {
  index: number;
  node: SplitNodeInternal;
  sizes: number[];
}

interface DetachTabFromTreeInput {
  tabId: string;
  preserveEmptyPaneId?: string | null;
  replacementFocusedTabId?: string | null;
}

interface DetachTabFromTreeResult {
  root: SplitNodeInternal;
  tab: WorkspaceTab | null;
  sourcePaneId: string | null;
}

interface InsertTabIntoPaneInput {
  insertionPosition?: WorkspaceTabInsertionPosition;
  paneId: string;
  tab: WorkspaceTab;
  focusTabId?: string | null;
}

interface InsertSplitInternalInput {
  root: SplitNodeInternal;
  targetPaneId: string;
  tabId: string;
  position: "left" | "right" | "top" | "bottom";
  createNodeId: (prefix: WorkspaceLayoutNodeIdPrefix) => string;
  replacementFocusedTabId?: string | null;
}

interface InsertSplitInternalResult {
  root: SplitNodeInternal;
  newPaneId: string;
}

/**
 * Where an open wants its tab, and how hard it wants it there.
 *
 * The distinction only shows up when the tab already exists somewhere. A user who
 * picks Changes from a specific pane's `+` menu is placing it there and expects it
 * to arrive. A file link in an agent's output is a supporting open with an opinion
 * about new tabs only — it must never yank a tab out from under the pane the user
 * deliberately moved it to.
 */
export type WorkspaceTabPlacement =
  /** Pane-local affordance: new tabs open here, existing tabs move here. */
  | { mode: "pane"; paneId: string }
  /** Implicit open: new tabs open here, existing tabs stay where the user left them. */
  | { mode: "prefer"; paneId: string }
  /** The user is working in the focused pane, whichever one that is. */
  | { mode: "focused" }
  /** Nobody placed this tab — reconciliation and other opens with no user behind them. */
  | { mode: "ambient" };

export const FOCUSED_PANE_PLACEMENT: WorkspaceTabPlacement = { mode: "focused" };
export const AMBIENT_PLACEMENT: WorkspaceTabPlacement = { mode: "ambient" };

export interface WorkspaceTabInsertionPosition {
  afterTabId?: string;
  atIndex?: number;
}

interface OpenTabInLayoutInput {
  insertionPosition?: WorkspaceTabInsertionPosition;
  layout: WorkspaceLayout;
  target: WorkspaceTabTarget;
  now: number;
  placement: WorkspaceTabPlacement;
  /** Required so a new caller cannot silently opt out of Explorer placement rules. */
  explorerSidebarPaneId: string | null;
  /** Live sheets share the workspace's panel-instance namespace with its tabs. */
  reservedTabIds?: ReadonlySet<string>;
  paneFocusHistory?: PaneTabFocusHistory;
}

interface CreateTabInLayoutInput extends OpenTabInLayoutInput {
  createTabId: () => string;
  state?: JsonValue;
}

interface OpenTabInLayoutResult {
  layout: WorkspaceLayout;
  tabId: string;
}

interface RetargetTabInLayoutInput {
  explorerSidebarPaneId: string | null;
  layout: WorkspaceLayout;
  tabId: string;
  target: WorkspaceTabTarget;
}

interface ReplaceTabTargetInLayoutInput extends Omit<
  RetargetTabInLayoutInput,
  "explorerSidebarPaneId"
> {
  createTabId: () => string;
  state?: JsonValue;
}

interface RetargetTabInLayoutResult {
  layout: WorkspaceLayout;
  tabId: string;
}

interface ConvertDraftToAgentInLayoutInput {
  explorerSidebarPaneId: string | null;
  layout: WorkspaceLayout;
  tabId: string;
  agentId: string;
}

interface ConvertDraftToAgentInLayoutResult {
  layout: WorkspaceLayout;
  tabId: string;
}

interface ReorderFocusedPaneTabsInLayoutInput {
  layout: WorkspaceLayout;
  tabIds: string[];
}

interface CloseTabInLayoutInput {
  layout: WorkspaceLayout;
  tabId: string;
  explorerSidebarPaneId: string | null;
}

interface ClosePaneInLayoutInput {
  layout: WorkspaceLayout;
  paneId: string;
  explorerSidebarPaneId?: string | null;
}

interface SplitPaneInLayoutInput {
  layout: WorkspaceLayout;
  tabId: string;
  targetPaneId: string;
  position: "left" | "right" | "top" | "bottom";
  createNodeId: (prefix: WorkspaceLayoutNodeIdPrefix) => string;
  maxTreeDepth: number;
  paneFocusHistory?: PaneTabFocusHistory;
}

interface SplitPaneInLayoutResult {
  layout: WorkspaceLayout;
  paneId: string;
}

interface SplitPaneEmptyInLayoutInput {
  layout: WorkspaceLayout;
  targetPaneId: string;
  position: "left" | "right" | "top" | "bottom";
  createNodeId: (prefix: WorkspaceLayoutNodeIdPrefix) => string;
  maxTreeDepth: number;
}

interface SplitWorkspaceRootRightInLayoutInput {
  layout: WorkspaceLayout;
  createNodeId: (prefix: WorkspaceLayoutNodeIdPrefix) => string;
  maxTreeDepth: number;
}

interface MoveTabToPaneInLayoutInput {
  layout: WorkspaceLayout;
  tabId: string;
  toPaneId: string;
  explorerSidebarPaneId?: string | null;
  paneFocusHistory?: PaneTabFocusHistory;
}

interface FocusTabInLayoutInput {
  layout: WorkspaceLayout;
  tabId: string;
}

interface SelectTabInPaneInLayoutInput extends FocusTabInLayoutInput {
  paneId: string;
}

interface FocusPaneInLayoutInput {
  layout: WorkspaceLayout;
  paneId: string;
}

interface ResizeSplitInLayoutInput {
  layout: WorkspaceLayout;
  groupId: string;
  sizes: number[];
}

interface ReorderPaneTabsInLayoutInput {
  layout: WorkspaceLayout;
  paneId: string;
  tabIds: string[];
}

export interface WorkspaceTabReconcileState {
  layout: WorkspaceLayout;
  reservedTabIds?: ReadonlySet<string>;
  pinnedAgentIds?: ReadonlySet<string> | null;
  hiddenAgentIds?: ReadonlySet<string> | null;
  explorerSidebarPaneId: string | null;
  /** Tabs holding unsaved work that reconciliation must not close automatically. */
  isTabModified: (tabId: string) => boolean;
}

export interface WorkspaceTabSnapshot {
  agentsHydrated: boolean;
  terminalsHydrated: boolean;
  /** True once initial terminal lookup has settled (succeeded or errored); defaults to terminalsHydrated. */
  terminalsSettled?: boolean;
  activeAgentIds: Iterable<string>;
  /** In the order their tabs open: oldest agent first. */
  autoOpenAgentIds: Iterable<string>;
  /** Agents another workspace owns. A predicate, because the host can have thousands. */
  foreignAgentIds?: { has(agentId: string): boolean };
  knownTerminalIds?: Iterable<string>;
  standaloneTerminalIds: Iterable<string>;
  /** Terminals being created that the list may not show yet. Their tabs are left as they are. */
  pendingTerminalIds?: Iterable<string>;
  /** A terminal whose id only the host knows is being created, so no terminal tab is added. */
  hasActivePendingTerminalCreate?: boolean;
  hasActivePendingDraftCreate?: boolean;
}

export const DEFAULT_PANE_ID = "main";
/** The pane id is persisted, so it keeps its pre-rename spelling. */
export const EXPLORER_SIDEBAR_PANE_ID = "explorer";
const DEFAULT_LAYOUT_GROUP_ID = "workspace-root";

function trimNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeTabIds(list: unknown): string[] {
  if (!Array.isArray(list)) {
    return [];
  }
  const next: string[] = [];
  const seen = new Set<string>();
  for (const value of list) {
    const tabId = trimNonEmpty(typeof value === "string" ? value : null);
    if (!tabId || seen.has(tabId)) {
      continue;
    }
    seen.add(tabId);
    next.push(tabId);
  }
  return next;
}

function createPaneNode(input: {
  id: string;
  tabs?: WorkspaceTab[];
  focusedTabId?: string | null;
  hidden?: boolean;
}): SplitNodeInternal {
  const normalizedTabs = normalizeWorkspaceTabs(input.tabs ?? []);
  const tabIds = normalizedTabs.map((tab) => tab.tabId);
  const focusedTabId = tabIds.includes(input.focusedTabId ?? "")
    ? (input.focusedTabId ?? null)
    : (tabIds[tabIds.length - 1] ?? null);

  return {
    kind: "pane",
    pane: {
      id: input.id,
      tabs: normalizedTabs,
      tabIds,
      focusedTabId,
      ...(input.hidden === true ? { hidden: true } : {}),
    },
  };
}

function ensureRetainedPaneHasTab(pane: SplitPaneInternal): SplitPaneInternal {
  if (pane.tabs.length > 0) {
    return pane;
  }
  const newTab = createNewWorkspaceTab();
  return normalizePaneAfterTabChange({
    ...pane,
    tabs: [newTab],
    focusedTabId: newTab.tabId,
  });
}

function isSoleNewTabPane(pane: SplitPaneInternal): boolean {
  return pane.tabs.length === 1 && pane.tabs[0]?.target.kind === "new_tab";
}

function createGroupNode(input: {
  id: string;
  direction: "horizontal" | "vertical";
  children: SplitNodeInternal[];
  sizes?: number[];
}): SplitNodeInternal {
  return {
    kind: "group",
    group: {
      id: input.id,
      direction: input.direction,
      children: input.children,
      sizes: normalizeSizes({
        sizes: input.sizes ?? input.children.map(() => 1 / Math.max(input.children.length, 1)),
        count: input.children.length,
      }),
    },
  };
}

function normalizeWorkspaceTab(value: unknown): WorkspaceTab | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const tab = value as WorkspaceTab;
  const target = normalizeWorkspaceTabTarget(tab.target);
  if (!target) {
    return null;
  }
  const persistedTabId = trimNonEmpty(tab.tabId);
  if (!persistedTabId && target.kind === "new_tab") {
    return null;
  }
  const tabId = persistedTabId ?? buildDeterministicWorkspaceTabId(target);
  if (!tabId) {
    return null;
  }
  return {
    tabId,
    target,
    createdAt: typeof tab.createdAt === "number" ? tab.createdAt : Date.now(),
    ...(tab.state !== undefined ? { state: tab.state } : {}),
  };
}

function normalizeWorkspaceTabs(input: unknown): WorkspaceTab[] {
  if (!Array.isArray(input)) {
    return [];
  }
  // Preserve colliding entries until the whole layout can assign each an identity.
  const next: WorkspaceTab[] = [];
  for (const value of input) {
    const tab = normalizeWorkspaceTab(value);
    if (tab) next.push(tab);
  }
  return next;
}

function normalizeSizes(input: NormalizeSizesInput): number[] {
  if (input.count <= 0) {
    return [];
  }

  const raw = input.sizes.slice(0, input.count);
  while (raw.length < input.count) {
    raw.push(1);
  }

  const sanitized = raw.map((value) => (Number.isFinite(value) && value > 0 ? value : 1));
  const total = sanitized.reduce((sum, value) => sum + value, 0);
  if (total <= 0) {
    return Array.from({ length: input.count }, () => 1 / input.count);
  }
  const sizes = sanitized.map((value) => value / total);
  // Division can underflow. Give zero ratios the same weight as invalid saved sizes.
  return sizes.includes(0) ? normalizeSizes({ sizes, count: input.count }) : sizes;
}

export function clampNormalizedSizes(sizes: number[]): number[] {
  if (sizes.length === 0) {
    return [];
  }

  const normalized = normalizeSizes({ sizes, count: sizes.length });
  if (sizes.length === 1) {
    return [1];
  }
  if (sizes.length * MIN_SPLIT_SIZE > 1) {
    return Array.from({ length: sizes.length }, () => 1 / sizes.length);
  }

  const nextSizes = Array.from({ length: sizes.length }, () => 0);
  const unlocked = new Set(normalized.map((_, index) => index));
  let remainingTotal = 1;

  while (unlocked.size > 0) {
    let unlockedWeight = 0;
    for (const index of unlocked) {
      unlockedWeight += normalized[index] ?? 0;
    }

    if (unlockedWeight <= 0) {
      const evenShare = remainingTotal / unlocked.size;
      for (const index of unlocked) {
        nextSizes[index] = evenShare;
      }
      break;
    }

    const nextLocked: number[] = [];
    for (const index of unlocked) {
      const proposedSize = ((normalized[index] ?? 0) / unlockedWeight) * remainingTotal;
      if (proposedSize < MIN_SPLIT_SIZE) {
        nextLocked.push(index);
      }
    }

    if (nextLocked.length === 0) {
      for (const index of unlocked) {
        nextSizes[index] = ((normalized[index] ?? 0) / unlockedWeight) * remainingTotal;
      }
      break;
    }

    for (const index of nextLocked) {
      nextSizes[index] = MIN_SPLIT_SIZE;
      unlocked.delete(index);
      remainingTotal -= MIN_SPLIT_SIZE;
    }
  }

  return normalizeSizes({ sizes: nextSizes, count: nextSizes.length });
}

function asInternalNode(node: SplitNode): SplitNodeInternal {
  return node as SplitNodeInternal;
}

function asInternalLayout(layout: WorkspaceLayout): {
  root: SplitNodeInternal;
  focusedPaneId: string | null;
} {
  return layout as { root: SplitNodeInternal; focusedPaneId: string | null };
}

function findPanePathById(
  node: SplitNodeInternal,
  paneId: string,
  path: number[] = [],
): number[] | null {
  if (node.kind === "pane") {
    return node.pane.id === paneId ? path : null;
  }
  for (let index = 0; index < node.group.children.length; index += 1) {
    const childPath = findPanePathById(node.group.children[index], paneId, [...path, index]);
    if (childPath) {
      return childPath;
    }
  }
  return null;
}

function findPanePathContainingTab(
  node: SplitNodeInternal,
  tabId: string,
  path: number[] = [],
): number[] | null {
  if (node.kind === "pane") {
    return node.pane.tabs.some((tab) => tab.tabId === tabId) ? path : null;
  }
  for (let index = 0; index < node.group.children.length; index += 1) {
    const childPath = findPanePathContainingTab(node.group.children[index], tabId, [
      ...path,
      index,
    ]);
    if (childPath) {
      return childPath;
    }
  }
  return null;
}

function findGroupPathById(
  node: SplitNodeInternal,
  groupId: string,
  path: number[] = [],
): number[] | null {
  if (node.kind === "pane") {
    return null;
  }
  if (node.group.id === groupId) {
    return path;
  }
  for (let index = 0; index < node.group.children.length; index += 1) {
    const childPath = findGroupPathById(node.group.children[index], groupId, [...path, index]);
    if (childPath) {
      return childPath;
    }
  }
  return null;
}

/**
 * The group holding the node at `targetPath`, or null when that node is the whole tree.
 *
 * Ask `targetPath`, never the parent path: `targetPath.slice(0, -1)` is empty both for "this node
 * is the root" and for "this node is a direct child of the root group". Treating the second case as
 * parentless wraps root-level panes in a redundant group on every split, which reparents the
 * existing pane and remounts its whole subtree.
 */
function findParentGroup(root: SplitNodeInternal, targetPath: number[]): SplitNodeInternal | null {
  if (targetPath.length === 0) {
    return null;
  }
  return getNodeAtPath(root, targetPath.slice(0, -1));
}

function getNodeAtPath(node: SplitNodeInternal, path: number[]): SplitNodeInternal {
  let current = node;
  for (const index of path) {
    invariant(current.kind === "group", "Expected group while traversing split tree");
    current = current.group.children[index];
  }
  return current;
}

function replaceNodeAtPath(
  node: SplitNodeInternal,
  path: number[],
  updater: (node: SplitNodeInternal) => SplitNodeInternal,
): SplitNodeInternal {
  if (path.length === 0) {
    return updater(node);
  }

  invariant(node.kind === "group", "Expected group while replacing split tree node");
  const [index, ...rest] = path;
  const nextChildren = node.group.children.map((child, childIndex) =>
    childIndex === index ? replaceNodeAtPath(child, rest, updater) : child,
  );

  return createGroupNode({
    id: node.group.id,
    direction: node.group.direction,
    children: nextChildren,
    sizes: node.group.sizes,
  });
}

function insertChildIntoGroup(
  groupNode: SplitNodeInternal,
  input: InsertChildIntoGroupInput,
): SplitNodeInternal {
  invariant(groupNode.kind === "group", "Expected group for split insertion");
  const nextChildren = groupNode.group.children.slice();
  nextChildren.splice(input.index, 0, input.node);
  return createGroupNode({
    id: groupNode.group.id,
    direction: groupNode.group.direction,
    children: nextChildren,
    sizes: input.sizes,
  });
}

function listPaneIds(node: SplitNodeInternal): string[] {
  if (node.kind === "pane") {
    return node.pane.hidden === true ? [] : [node.pane.id];
  }
  const next: string[] = [];
  for (const child of node.group.children) {
    next.push(...listPaneIds(child));
  }
  return next;
}

function findNearestSiblingPaneId(root: SplitNodeInternal, paneId: string): string | null {
  const path = findPanePathById(root, paneId);
  if (!path || path.length === 0) {
    return null;
  }

  for (let depth = path.length - 1; depth >= 0; depth -= 1) {
    const parentPath = path.slice(0, depth);
    const childIndex = path[depth];
    const parentNode = getNodeAtPath(root, parentPath);
    invariant(parentNode.kind === "group", "Expected parent group for pane lookup");

    for (let index = childIndex - 1; index >= 0; index -= 1) {
      const paneIds = listPaneIds(parentNode.group.children[index]);
      if (paneIds.length > 0) {
        return paneIds[paneIds.length - 1] ?? null;
      }
    }

    for (let index = childIndex + 1; index < parentNode.group.children.length; index += 1) {
      const paneIds = listPaneIds(parentNode.group.children[index]);
      if (paneIds.length > 0) {
        return paneIds[0] ?? null;
      }
    }
  }

  return null;
}

function normalizePaneAfterTabChange(pane: SplitPaneInternal): SplitPaneInternal {
  const tabs = normalizeWorkspaceTabs(pane.tabs);
  const tabIds = tabs.map((tab) => tab.tabId);
  const focusedTabId = tabIds.includes(pane.focusedTabId ?? "")
    ? pane.focusedTabId
    : (tabIds[tabIds.length - 1] ?? null);

  return {
    id: pane.id,
    tabs,
    tabIds,
    focusedTabId,
    ...(pane.hidden === true ? { hidden: true } : {}),
  };
}

function normalizePaneNode(rawPane: SplitPaneInternal | undefined): SplitNodeInternal | null {
  const paneId = trimNonEmpty(rawPane?.id);
  if (!paneId) {
    return null;
  }
  const tabs = normalizeWorkspaceTabs(rawPane?.tabs);
  const tabIds = normalizeTabIds(rawPane?.tabIds);
  const mergedTabs =
    tabs.length > 0
      ? tabs
      : tabIds.map((tabId) => ({
          tabId,
          target: { kind: "draft", draftId: tabId } as WorkspaceTabTarget,
          createdAt: Date.now(),
        }));
  return createPaneNode({
    id: paneId,
    tabs: mergedTabs,
    focusedTabId: trimNonEmpty(rawPane?.focusedTabId) ?? null,
    hidden: rawPane?.hidden === true,
  });
}

function normalizeGroupNode(rawGroup: SplitGroupInternal | undefined): SplitNodeInternal | null {
  if (!rawGroup) {
    return null;
  }
  const groupId = trimNonEmpty(rawGroup?.id);
  const direction = rawGroup?.direction;
  if (!groupId || (direction !== "horizontal" && direction !== "vertical")) {
    return null;
  }

  const children = Array.isArray(rawGroup.children)
    ? rawGroup.children
        .map((child) => normalizeNode(child))
        .filter((child): child is SplitNodeInternal => child !== null)
    : [];
  if (children.length === 0) {
    return null;
  }
  if (children.length === 1) {
    return children[0] ?? null;
  }

  return createGroupNode({
    id: groupId,
    direction,
    children,
    sizes: Array.isArray(rawGroup.sizes) ? rawGroup.sizes : [],
  });
}

function normalizeNode(node: unknown): SplitNodeInternal | null {
  if (!node || typeof node !== "object") {
    return null;
  }

  if ((node as SplitNode).kind === "pane") {
    return normalizePaneNode((node as { pane?: SplitPaneInternal }).pane);
  }

  if ((node as SplitNode).kind === "group") {
    return normalizeGroupNode((node as { group?: SplitGroupInternal }).group);
  }

  return null;
}

function reorderTabsForPane(input: ReorderTabsForPaneInput): SplitPaneInternal {
  const nextIds = normalizeTabIds(input.tabIds);
  const byId = new Map(input.pane.tabs.map((tab) => [tab.tabId, tab]));
  const reordered: WorkspaceTab[] = [];
  const seen = new Set<string>();

  for (const tabId of nextIds) {
    const tab = byId.get(tabId);
    if (!tab || seen.has(tabId)) {
      continue;
    }
    seen.add(tabId);
    reordered.push(tab);
  }

  for (const tab of input.pane.tabs) {
    if (seen.has(tab.tabId)) {
      continue;
    }
    seen.add(tab.tabId);
    reordered.push(tab);
  }

  return normalizePaneAfterTabChange({
    ...input.pane,
    tabs: reordered,
  });
}

function removePaneByPath(root: SplitNodeInternal, path: number[]): SplitNodeInternal {
  if (path.length === 0) {
    invariant(root.kind === "pane", "Expected pane at root while removing pane");
    return createPaneNode({ id: root.pane.id, tabs: [createNewWorkspaceTab()] });
  }

  const parentPath = path.slice(0, -1);
  const removeIndex = path[path.length - 1];
  const parentNode = getNodeAtPath(root, parentPath);
  invariant(parentNode.kind === "group", "Expected parent group while removing pane");

  const nextParentChildren = parentNode.group.children.filter((_, index) => index !== removeIndex);
  invariant(nextParentChildren.length > 0, "Split tree cannot remove the final pane");

  const nextParentNode =
    nextParentChildren.length === 1
      ? nextParentChildren[0]
      : createGroupNode({
          id: parentNode.group.id,
          direction: parentNode.group.direction,
          children: nextParentChildren,
          sizes: parentNode.group.sizes.filter((_, index) => index !== removeIndex),
        });

  return replaceNodeAtPath(root, parentPath, () => nextParentNode);
}

function detachTabFromTree(
  root: SplitNodeInternal,
  input: DetachTabFromTreeInput,
): DetachTabFromTreeResult {
  const panePath = findPanePathContainingTab(root, input.tabId);
  if (!panePath) {
    return { root, tab: null, sourcePaneId: null };
  }

  const paneNode = getNodeAtPath(root, panePath);
  invariant(paneNode.kind === "pane", "Expected pane while detaching tab");
  const tab = paneNode.pane.tabs.find((entry) => entry.tabId === input.tabId) ?? null;
  if (!tab) {
    return { root, tab: null, sourcePaneId: paneNode.pane.id };
  }

  const nextPane = normalizePaneAfterTabChange({
    ...paneNode.pane,
    tabs: paneNode.pane.tabs.filter((entry) => entry.tabId !== input.tabId),
    focusedTabId:
      paneNode.pane.focusedTabId === input.tabId
        ? (input.replacementFocusedTabId ?? paneNode.pane.focusedTabId)
        : paneNode.pane.focusedTabId,
  });

  const nextRoot = replaceNodeAtPath(root, panePath, () => ({ kind: "pane", pane: nextPane }));
  if (nextPane.tabs.length > 0 || nextPane.id === input.preserveEmptyPaneId) {
    return {
      root:
        nextPane.tabs.length > 0
          ? nextRoot
          : replaceNodeAtPath(nextRoot, panePath, () => ({
              kind: "pane",
              pane: ensureRetainedPaneHasTab(nextPane),
            })),
      tab,
      sourcePaneId: paneNode.pane.id,
    };
  }

  return {
    root: removePaneByPath(nextRoot, panePath),
    tab,
    sourcePaneId: paneNode.pane.id,
  };
}

function insertTabIntoPane(
  root: SplitNodeInternal,
  input: InsertTabIntoPaneInput,
): SplitNodeInternal {
  const panePath = findPanePathById(root, input.paneId);
  invariant(panePath, `Pane not found: ${input.paneId}`);
  return replaceNodeAtPath(root, panePath, (node) => {
    invariant(node.kind === "pane", "Expected pane while inserting tab");
    const existingIndex = node.pane.tabs.findIndex((tab) => tab.tabId === input.tab.tabId);
    let nextTabs: WorkspaceTab[];
    if (input.tab.target.kind !== "new_tab" && isSoleNewTabPane(node.pane)) {
      nextTabs = [input.tab];
    } else if (existingIndex >= 0) {
      nextTabs = node.pane.tabs.map((tab, index) => (index === existingIndex ? input.tab : tab));
    } else {
      nextTabs = [...node.pane.tabs];
      const afterIndex = input.insertionPosition?.afterTabId
        ? nextTabs.findIndex((tab) => tab.tabId === input.insertionPosition?.afterTabId)
        : -1;
      let insertAt = nextTabs.length;
      if (afterIndex >= 0) {
        insertAt = afterIndex + 1;
      } else if (input.insertionPosition?.atIndex !== undefined) {
        insertAt = Math.max(0, Math.min(input.insertionPosition.atIndex, nextTabs.length));
      }
      nextTabs.splice(insertAt, 0, input.tab);
    }
    return {
      kind: "pane",
      pane: normalizePaneAfterTabChange({
        ...node.pane,
        tabs: nextTabs,
        focusedTabId: input.focusTabId ?? input.tab.tabId,
      }),
    };
  });
}

function focusTabInPane(root: SplitNodeInternal, paneId: string, tabId: string): SplitNodeInternal {
  const panePath = findPanePathById(root, paneId);
  invariant(panePath, `Pane not found: ${paneId}`);
  return replaceNodeAtPath(root, panePath, (node) => {
    invariant(node.kind === "pane", "Expected pane while focusing tab");
    return {
      kind: "pane",
      pane: normalizePaneAfterTabChange({
        ...node.pane,
        focusedTabId: tabId,
        hidden: undefined,
      }),
    };
  });
}

function replaceTabInTree(
  root: SplitNodeInternal,
  input: {
    tabId: string;
    nextTabId: string;
    target: WorkspaceTabTarget;
    state?: JsonValue;
  },
): SplitNodeInternal {
  const panePath = findPanePathContainingTab(root, input.tabId);
  invariant(panePath, `Tab not found: ${input.tabId}`);
  return replaceNodeAtPath(root, panePath, (node) => {
    invariant(node.kind === "pane", "Expected pane while replacing tab");
    return {
      kind: "pane",
      pane: normalizePaneAfterTabChange({
        ...node.pane,
        tabs: node.pane.tabs.map((tab) => {
          if (tab.tabId !== input.tabId) return tab;
          return {
            tabId: input.nextTabId,
            target: input.target,
            createdAt: tab.createdAt,
            ...(input.state !== undefined ? { state: input.state } : {}),
          };
        }),
        focusedTabId:
          node.pane.focusedTabId === input.tabId ? input.nextTabId : node.pane.focusedTabId,
      }),
    };
  });
}

function updateGroupSizesInTree(
  root: SplitNodeInternal,
  input: UpdateGroupSizesInTreeInput,
): SplitNodeInternal {
  const groupPath = findGroupPathById(root, input.groupId);
  if (!groupPath) {
    return root;
  }
  return replaceNodeAtPath(root, groupPath, (node) => {
    invariant(node.kind === "group", "Expected group while resizing split");
    if (input.sizes.length !== node.group.children.length) {
      return node;
    }
    return createGroupNode({
      id: node.group.id,
      direction: node.group.direction,
      children: node.group.children,
      sizes: clampNormalizedSizes(input.sizes),
    });
  });
}

function updatePaneInTree(
  root: SplitNodeInternal,
  input: UpdatePaneInTreeInput,
): SplitNodeInternal {
  const panePath = findPanePathById(root, input.paneId);
  if (!panePath) {
    return root;
  }
  return replaceNodeAtPath(root, panePath, (node) => {
    invariant(node.kind === "pane", "Expected pane while updating pane");
    return {
      kind: "pane",
      pane: normalizePaneAfterTabChange(input.updater(node.pane)),
    };
  });
}

interface PlacePaneBesideTargetInput {
  root: SplitNodeInternal;
  targetPaneId: string;
  paneNode: SplitNodeInternal;
  position: "left" | "right" | "top" | "bottom";
  createNodeId: (prefix: WorkspaceLayoutNodeIdPrefix) => string;
}

/**
 * The tree the main canvas draws. The Explorer is docked outside it, and with it taken out a
 * group's children share the space evenly unless the group has explicit sizes.
 */
export function resolveMainSplitTree(
  node: SplitNode,
  explorerPaneId: string | null,
): SplitNode | null {
  if (!explorerPaneId) {
    return node;
  }
  if (node.kind === "pane") {
    return node.pane.id === explorerPaneId ? null : node;
  }

  const children = node.group.children.flatMap((child) => {
    const nextChild = resolveMainSplitTree(child, explorerPaneId);
    return nextChild ? [nextChild] : [];
  });
  if (children.length === 0) {
    return null;
  }
  if (children.length === 1) {
    return children[0] ?? null;
  }
  return {
    kind: "group",
    group: {
      ...node.group,
      children,
      sizes: children.map(() => 1 / children.length),
    },
  };
}

/** The sizes the canvas draws a group with: the saved ones while they have one entry per child. */
export function resolveGroupSizes(group: SplitGroup, savedSizes: number[] | undefined): number[] {
  return savedSizes?.length === group.children.length ? savedSizes : group.sizes;
}

function splitNodeId(node: SplitNode): string {
  return node.kind === "pane" ? node.pane.id : node.group.id;
}

function findGroupHolding(node: SplitNode, paneId: string): SplitGroup | null {
  if (node.kind === "pane") return null;
  for (const child of node.group.children) {
    if (child.kind === "pane" && child.pane.id === paneId) return node.group;
    const nested = findGroupHolding(child, paneId);
    if (nested) return nested;
  }
  return null;
}

function findGroupById(node: SplitNode, groupId: string): SplitGroup | null {
  if (node.kind === "pane") return null;
  if (node.group.id === groupId) return node.group;
  for (const child of node.group.children) {
    const nested = findGroupById(child, groupId);
    if (nested) return nested;
  }
  return null;
}

/**
 * Explicit sizes for a split that asked for a share: the new pane takes it out of the space the
 * target is drawn with, and its other neighbors keep theirs. `before` and `after` are main split
 * trees; `explicitSizes` are the workspace's, by group id.
 */
export function resolveRequestedSplitSizes(input: {
  before: SplitNode | null;
  after: SplitNode | null;
  explicitSizes: Record<string, number[]> | undefined;
  targetPaneId: string;
  newPaneId: string;
  newPaneShare: number;
}): { groupId: string; sizes: number[] } | null {
  const group = input.after ? findGroupHolding(input.after, input.newPaneId) : null;
  if (!group) return null;

  // The group is new when the split wrapped the target, which then had all of it.
  const previous = input.before ? findGroupById(input.before, group.id) : null;
  const drawn = new Map<string, number>();
  if (previous) {
    const sizes = resolveGroupSizes(previous, input.explicitSizes?.[previous.id]);
    previous.children.forEach((child, index) => drawn.set(splitNodeId(child), sizes[index] ?? 0));
  }
  const evenShare = 1 / group.children.length;
  const targetSize = previous ? (drawn.get(input.targetPaneId) ?? evenShare) : 1;
  const share = Math.min(Math.max(input.newPaneShare, 0), 1);

  const sizes = group.children.map((child) => {
    const id = splitNodeId(child);
    if (id === input.newPaneId) return targetSize * share;
    if (id === input.targetPaneId) return targetSize * (1 - share);
    return drawn.get(id) ?? evenShare;
  });
  const total = sizes.reduce((sum, size) => sum + size, 0);
  return { groupId: group.id, sizes: sizes.map((size) => size / total) };
}

/** Puts a pane on one side of another, halving the target's space. */
function placePaneBesideTarget(input: PlacePaneBesideTargetInput): SplitNodeInternal {
  const direction =
    input.position === "left" || input.position === "right" ? "horizontal" : "vertical";
  const insertAfter = input.position === "right" || input.position === "bottom";

  const targetPath = findPanePathById(input.root, input.targetPaneId);
  invariant(targetPath, `Target pane not found: ${input.targetPaneId}`);
  const targetNode = getNodeAtPath(input.root, targetPath);
  invariant(targetNode.kind === "pane", "Expected target pane");

  const parentPath = targetPath.slice(0, -1);
  const targetIndex = targetPath[targetPath.length - 1] ?? 0;
  const parentNode = findParentGroup(input.root, targetPath);

  if (parentNode?.kind === "group" && parentNode.group.direction === direction) {
    const targetSize = parentNode.group.sizes[targetIndex] ?? 0;
    const nextSizes = parentNode.group.sizes.slice();
    const insertIndex = insertAfter ? targetIndex + 1 : targetIndex;
    nextSizes.splice(insertIndex, 0, targetSize / 2);
    nextSizes[targetIndex + (insertAfter ? 0 : 1)] = targetSize / 2;
    return replaceNodeAtPath(input.root, parentPath, () =>
      insertChildIntoGroup(parentNode, {
        index: insertIndex,
        node: input.paneNode,
        sizes: nextSizes,
      }),
    );
  }

  const newGroup = createGroupNode({
    id: input.createNodeId("group"),
    direction,
    children: insertAfter ? [targetNode, input.paneNode] : [input.paneNode, targetNode],
    sizes: [0.5, 0.5],
  });
  return replaceNodeAtPath(input.root, targetPath, () => newGroup);
}

function insertSplitInternal(input: InsertSplitInternalInput): InsertSplitInternalResult {
  const targetPathBeforeDetach = findPanePathById(input.root, input.targetPaneId);
  invariant(targetPathBeforeDetach, `Target pane not found: ${input.targetPaneId}`);

  const detached = detachTabFromTree(input.root, {
    tabId: input.tabId,
    preserveEmptyPaneId: input.targetPaneId,
    replacementFocusedTabId: input.replacementFocusedTabId,
  });
  invariant(detached.tab, `Tab not found: ${input.tabId}`);

  const newPaneId = input.createNodeId("pane");
  const root = placePaneBesideTarget({
    root: detached.root,
    targetPaneId: input.targetPaneId,
    paneNode: createPaneNode({
      id: newPaneId,
      tabs: [detached.tab],
      focusedTabId: detached.tab.tabId,
    }),
    position: input.position,
    createNodeId: input.createNodeId,
  });

  return { root, newPaneId };
}

function repairDuplicateTabIds(root: SplitNodeInternal): {
  root: SplitNodeInternal;
  ambiguousIds: ReadonlySet<string>;
} {
  const keepers = new Map<string, WorkspaceTab>();
  const ambiguousIds = new Set<string>();
  for (const tab of collectAllTabs(root)) {
    const keeper = keepers.get(tab.tabId);
    if (!keeper) {
      keepers.set(tab.tabId, tab);
      continue;
    }
    ambiguousIds.add(tab.tabId);
    if (
      buildDeterministicWorkspaceTabId(tab.target) === tab.tabId &&
      buildDeterministicWorkspaceTabId(keeper.target) !== keeper.tabId
    ) {
      keepers.set(tab.tabId, tab);
    }
  }
  if (ambiguousIds.size === 0) return { root, ambiguousIds };

  // Reserve every original id before assigning replacements, including hidden panes.
  const occupiedIds = new Set(keepers.keys());
  function repair(node: SplitNodeInternal): SplitNodeInternal {
    if (node.kind === "group") {
      return { ...node, group: { ...node.group, children: node.group.children.map(repair) } };
    }
    const focusedCandidates = node.pane.tabs.filter((tab) => tab.tabId === node.pane.focusedTabId);
    const focusedTab =
      focusedCandidates.find((tab) => keepers.get(tab.tabId) === tab) ?? focusedCandidates[0];
    let focusedTabId = node.pane.focusedTabId;
    const tabs = node.pane.tabs.map((tab) => {
      if (keepers.get(tab.tabId) === tab) return tab;
      const tabId = allocateWorkspaceTabId(
        buildDeterministicWorkspaceTabId(tab.target),
        occupiedIds,
      );
      occupiedIds.add(tabId);
      if (tab === focusedTab) focusedTabId = tabId;
      return { ...tab, tabId };
    });
    return {
      ...node,
      pane: { ...node.pane, tabs, tabIds: tabs.map((tab) => tab.tabId), focusedTabId },
    };
  }
  return { root: repair(root), ambiguousIds };
}

export function normalizeLayout(layout: unknown): WorkspaceLayout {
  if (!layout || typeof layout !== "object") {
    return createDefaultLayout();
  }

  const rawLayout = layout as WorkspaceLayout;
  const { root, ambiguousIds } = repairDuplicateTabIds(
    normalizeNode(rawLayout.root) ?? asInternalNode(createDefaultLayout().root),
  );
  const focusedPaneId =
    rawLayout.focusedPaneId === null ? null : trimNonEmpty(rawLayout.focusedPaneId);
  const resolvedFocusedPaneId =
    focusedPaneId === null
      ? null
      : ((focusedPaneId && findPaneById(root, focusedPaneId)?.id) ??
        collectAllPanes(root)[0]?.id ??
        DEFAULT_PANE_ID);

  const normalizedLayout = {
    root,
    focusedPaneId: resolvedFocusedPaneId,
  };
  const parentTabIdByTabId = normalizeParentTabMap({
    raw: rawLayout.parentTabIdByTabId,
    openTabIds: new Set(collectAllTabs(root).map((tab) => tab.tabId)),
  });

  if (parentTabIdByTabId) {
    // A duplicated id cannot identify either end of a parent relationship unambiguously.
    for (const [childId, parentId] of Object.entries(parentTabIdByTabId)) {
      if (ambiguousIds.has(childId) || ambiguousIds.has(parentId))
        delete parentTabIdByTabId[childId];
    }
    if (Object.keys(parentTabIdByTabId).length > 0)
      return { ...normalizedLayout, parentTabIdByTabId };
  }
  return normalizedLayout;
}

export function findPaneById(root: SplitNode, paneId: string | null | undefined): SplitPane | null {
  if (!paneId) {
    return null;
  }
  const internalRoot = asInternalNode(root);
  if (internalRoot.kind === "pane") {
    return internalRoot.pane.id === paneId ? internalRoot.pane : null;
  }
  for (const child of internalRoot.group.children) {
    const pane = findPaneById(child, paneId);
    if (pane) {
      return pane;
    }
  }
  return null;
}

const NO_PANE_TABS: readonly WorkspaceTab[] = [];

/** One pane's tabs by reference, so reading an unchanged layout again returns the same array. */
export function findPaneTabs(root: SplitNode, paneId: string): readonly WorkspaceTab[] {
  const pane = findPaneById(root, paneId) as SplitPaneInternal | null;
  return pane?.tabs ?? NO_PANE_TABS;
}

export function findPaneContainingTab(root: SplitNode, tabId: string): SplitPane | null {
  return findTabWithPane(root, tabId)?.pane ?? null;
}

export function findTabWithPane(root: SplitNode, tabId: string) {
  return findMatchingTabWithPane(root, (tab) => tab.tabId === tabId);
}

export function getTreeDepth(node: SplitNode): number {
  const internalNode = asInternalNode(node);
  if (internalNode.kind === "pane") {
    return 1;
  }
  return 1 + Math.max(...internalNode.group.children.map((child) => getTreeDepth(child)));
}

export function collectAllTabs(root: SplitNode): WorkspaceTab[] {
  const internalRoot = asInternalNode(root);
  if (internalRoot.kind === "pane") {
    return internalRoot.pane.tabs.slice();
  }
  return internalRoot.group.children.flatMap((child) => collectAllTabs(child));
}

export function findTabById(root: SplitNode, tabId: string): WorkspaceTab | undefined {
  return findTabWithPane(root, tabId)?.tab;
}

export function findTabMatching(
  root: SplitNode,
  predicate: (tab: WorkspaceTab) => boolean,
): WorkspaceTab | undefined {
  return findMatchingTabWithPane(root, predicate)?.tab;
}

function findMatchingTabWithPane(
  root: SplitNode,
  predicate: (tab: WorkspaceTab) => boolean,
): { pane: SplitPane; tab: WorkspaceTab } | undefined {
  const internal = asInternalNode(root);
  if (internal.kind === "pane") {
    const tab = internal.pane.tabs.find(predicate);
    return tab && { pane: internal.pane, tab };
  }
  for (const child of internal.group.children) {
    const match = findMatchingTabWithPane(child, predicate);
    if (match) return match;
  }
  return undefined;
}

export function collectAllPanes(root: SplitNode): SplitPane[] {
  const internalRoot = asInternalNode(root);
  if (internalRoot.kind === "pane") {
    return internalRoot.pane.hidden === true ? [] : [internalRoot.pane];
  }
  return internalRoot.group.children.flatMap((child) => collectAllPanes(child));
}

export function collectAllPanesIncludingHidden(root: SplitNode): SplitPane[] {
  const internalRoot = asInternalNode(root);
  if (internalRoot.kind === "pane") {
    return [internalRoot.pane];
  }
  return internalRoot.group.children.flatMap((child) => collectAllPanesIncludingHidden(child));
}

function isEphemeralTab(tab: WorkspaceTab): boolean {
  return tab.target.kind === "commit_diff" || tab.target.kind === "new_tab";
}

function stripEphemeralTabsFromNode(node: SplitNodeInternal): SplitNodeInternal {
  if (node.kind === "pane") {
    // Older layouts stored only tab IDs. Normalize those panes before reading tabs.
    if (!node.pane.tabs) {
      return normalizePaneNode(node.pane) ?? createPaneNode(node.pane);
    }
    const nextTabs = node.pane.tabs.filter((tab) => !isEphemeralTab(tab));
    if (nextTabs.length === node.pane.tabs.length) {
      return node;
    }
    // createPaneNode repoints focusedTabId to a surviving tab (or null) when the
    // previously focused tab was an ephemeral one that we just removed.
    return createPaneNode({
      id: node.pane.id,
      tabs: nextTabs,
      focusedTabId: node.pane.focusedTabId,
      hidden: node.pane.hidden,
    });
  }
  return createGroupNode({
    id: node.group.id,
    direction: node.group.direction,
    children: node.group.children.map((child) => stripEphemeralTabsFromNode(child)),
    sizes: node.group.sizes,
  });
}

/**
 * Returns a copy of `layout` with ephemeral tabs removed from each pane. Panes and
 * their structure remain so deserialization can restore empty panes explicitly.
 */
export function stripEphemeralTabsFromLayout(layout: WorkspaceLayout): WorkspaceLayout {
  const internalLayout = asInternalLayout(layout);
  const nextRoot = stripEphemeralTabsFromNode(internalLayout.root);
  return withNormalizedParentTabMap({
    root: nextRoot,
    focusedPaneId: internalLayout.focusedPaneId,
    parentTabIdByTabId: layout.parentTabIdByTabId,
  });
}

function restoreEmptyPanesInNode(
  node: SplitNodeInternal,
  explorerSidebarPaneId: string | null,
): SplitNodeInternal {
  if (node.kind === "pane") {
    return node.pane.tabs.length > 0
      ? node
      : createPaneNode({
          id: node.pane.id,
          tabs:
            node.pane.id === explorerSidebarPaneId
              ? createDefaultExplorerSidebarTabs()
              : [createNewWorkspaceTab()],
          hidden: node.pane.hidden,
        });
  }
  const children = node.group.children.map((child) =>
    restoreEmptyPanesInNode(child, explorerSidebarPaneId),
  );
  return children.every((child, index) => child === node.group.children[index])
    ? node
    : { ...node, group: { ...node.group, children } };
}

function findOrdinaryPane(
  root: SplitNodeInternal,
  explorerSidebarPaneId: string | null,
  visibleOnly: boolean,
): SplitPaneInternal | null {
  if (root.kind === "pane") {
    return root.pane.id === explorerSidebarPaneId || (visibleOnly && root.pane.hidden === true)
      ? null
      : root.pane;
  }
  for (const child of root.group.children) {
    const pane = findOrdinaryPane(child, explorerSidebarPaneId, visibleOnly);
    if (pane) return pane;
  }
  return null;
}

/** Restores the workspace canvas and empty tabs without changing Explorer or saved content. */
export function restoreWorkspaceLayout(
  layout: WorkspaceLayout,
  explorerSidebarPaneId: string | null,
  createNodeId = defaultWorkspaceLayoutIds.createNodeId,
): WorkspaceLayout {
  const normalized = normalizeLayout(layout);
  let root = asInternalNode(normalized.root);
  let focusedPaneId = normalized.focusedPaneId;
  const visibleOrdinaryPane = findOrdinaryPane(root, explorerSidebarPaneId, true);
  if (!visibleOrdinaryPane) {
    const ordinaryPane = findOrdinaryPane(root, explorerSidebarPaneId, false);
    if (ordinaryPane) {
      root = updatePaneInTree(root, {
        paneId: ordinaryPane.id,
        updater: (pane) => ({ ...pane, hidden: false }),
      });
      focusedPaneId = ordinaryPane.id;
    } else {
      // Explorer may have a generated persisted id; its role, not its spelling,
      // determines whether it can serve as the workspace canvas.
      focusedPaneId = DEFAULT_PANE_ID;
      if (explorerSidebarPaneId === DEFAULT_PANE_ID) {
        focusedPaneId = createNodeId("pane");
      }
      root = createGroupNode({
        id: createNodeId("group"),
        direction: "horizontal",
        children: [createPaneNode({ id: focusedPaneId, tabs: [] }), root],
        sizes: [0.78, 0.22],
      });
    }
  } else if (focusedPaneId === null) {
    // Parked focus has an in-memory restoration record that cannot survive reload.
    focusedPaneId = visibleOrdinaryPane.id;
  }
  return {
    ...normalized,
    focusedPaneId,
    root: restoreEmptyPanesInNode(root, explorerSidebarPaneId),
  };
}

export function getFocusedBrowserId(layout: WorkspaceLayout | null | undefined): string | null {
  if (!layout) {
    return null;
  }
  const focusedPane = findPaneById(layout.root, layout.focusedPaneId);
  if (!focusedPane?.focusedTabId || focusedPane.hidden === true) {
    return null;
  }
  const focusedTab = collectAllTabs(layout.root).find(
    (tab) => tab.tabId === focusedPane.focusedTabId,
  );
  return focusedTab?.target.kind === "browser" ? focusedTab.target.browserId : null;
}

export function createDefaultLayout(): WorkspaceLayout {
  return {
    root: createPaneNode({ id: DEFAULT_PANE_ID, tabs: [createNewWorkspaceTab()] }),
    focusedPaneId: DEFAULT_PANE_ID,
  };
}

function createDefaultExplorerSidebarTabs(): WorkspaceTab[] {
  const createdAt = Date.now();
  const targets = [{ kind: "files" }, { kind: "changes_tree" }] as const;
  return targets.map((target) => ({
    tabId: buildDeterministicWorkspaceTabId(target),
    target,
    createdAt,
  }));
}

/** The desktop companion pane exists before it is first shown. */
export function createWorkspaceLayoutWithExplorerSidebar(): WorkspaceLayout {
  return {
    root: createGroupNode({
      id: DEFAULT_LAYOUT_GROUP_ID,
      direction: "horizontal",
      children: [
        createPaneNode({ id: DEFAULT_PANE_ID, tabs: [createNewWorkspaceTab()] }),
        createPaneNode({
          id: EXPLORER_SIDEBAR_PANE_ID,
          tabs: createDefaultExplorerSidebarTabs(),
          hidden: true,
        }),
      ],
      sizes: [0.78, 0.22],
    }),
    focusedPaneId: DEFAULT_PANE_ID,
  };
}

export function insertSplit(
  root: SplitNode,
  targetPaneId: string,
  tabId: string,
  position: "left" | "right" | "top" | "bottom",
  createNodeId: (
    prefix: WorkspaceLayoutNodeIdPrefix,
  ) => string = defaultWorkspaceLayoutIds.createNodeId,
): SplitNode {
  return insertSplitInternal({
    root: asInternalNode(root),
    targetPaneId,
    tabId,
    position,
    createNodeId,
  }).root;
}

export function removePaneFromTree(root: SplitNode, paneId: string): SplitNode {
  const internalRoot = asInternalNode(root);
  const panePath = findPanePathById(internalRoot, paneId);
  if (!panePath) {
    return root;
  }
  return removePaneByPath(internalRoot, panePath);
}

export function removeTabFromTree(root: SplitNode, tabId: string): SplitNode {
  return detachTabFromTree(asInternalNode(root), {
    tabId,
    preserveEmptyPaneId: DEFAULT_PANE_ID,
  }).root;
}

function resolvePlacementPane(input: {
  layout: { root: SplitNodeInternal; focusedPaneId: string | null };
  target: WorkspaceTabTarget;
  placement: WorkspaceTabPlacement;
  explorerSidebarPaneId: string | null;
}): SplitPaneInternal | null {
  const supportsTarget = (pane: SplitPane) =>
    panelSupportsHost(
      input.target.kind,
      pane.id === input.explorerSidebarPaneId ? "explorer" : "main",
    );
  const requestedCandidate =
    input.placement.mode === "pane" || input.placement.mode === "prefer"
      ? findPaneById(input.layout.root, input.placement.paneId)
      : null;
  const requestedPane =
    requestedCandidate && supportsTarget(requestedCandidate) ? requestedCandidate : null;
  if (requestedPane) {
    return requestedPane as SplitPaneInternal;
  }

  const focusedCandidate = findPaneById(input.layout.root, input.layout.focusedPaneId);
  const focusedPane =
    (focusedCandidate && focusedCandidate.hidden !== true && supportsTarget(focusedCandidate)
      ? focusedCandidate
      : null) ?? collectAllPanes(input.layout.root).find(supportsTarget);
  if (focusedPane) {
    return focusedPane as SplitPaneInternal;
  }

  const hiddenExplorerPane = findPaneById(input.layout.root, input.explorerSidebarPaneId);
  return hiddenExplorerPane && supportsTarget(hiddenExplorerPane)
    ? (hiddenExplorerPane as SplitPaneInternal)
    : null;
}

function insertNewTabIntoPane(
  input: CreateTabInLayoutInput & { focus: boolean },
): OpenTabInLayoutResult | null {
  const layout = asInternalLayout(input.layout);
  const targetPane = resolvePlacementPane({
    layout,
    target: input.target,
    placement: input.placement,
    explorerSidebarPaneId: input.explorerSidebarPaneId,
  });
  if (!targetPane) {
    return null;
  }

  const occupiedIds = new Set(input.reservedTabIds);
  for (const tab of collectAllTabs(layout.root)) occupiedIds.add(tab.tabId);
  const tabId = allocateWorkspaceTabId(input.createTabId(), occupiedIds);
  const nextTab: WorkspaceTab = {
    tabId,
    target: input.target,
    createdAt: input.now,
    ...(input.state !== undefined ? { state: input.state } : {}),
  };

  const currentTab = isSoleNewTabPane(targetPane) ? targetPane.tabs[0] : null;
  if (currentTab && input.target.kind !== "new_tab") {
    return {
      tabId,
      layout: withNormalizedParentTabMap({
        root: replaceTabInTree(layout.root, {
          tabId: currentTab.tabId,
          nextTabId: tabId,
          target: input.target,
          state: input.state,
        }),
        focusedPaneId: input.focus ? targetPane.id : layout.focusedPaneId,
        parentTabIdByTabId: input.layout.parentTabIdByTabId,
      }),
    };
  }

  const preservedFocusTabId = targetPane.focusedTabId ?? tabId;

  return {
    tabId,
    layout: withNormalizedParentTabMap({
      root: insertTabIntoPane(layout.root, {
        paneId: targetPane.id,
        tab: nextTab,
        insertionPosition: input.insertionPosition,
        focusTabId: input.focus ? tabId : preservedFocusTabId,
      }),
      focusedPaneId: input.focus ? targetPane.id : layout.focusedPaneId,
      parentTabIdByTabId: input.layout.parentTabIdByTabId,
    }),
  };
}

function findExistingTabForTarget(root: SplitNodeInternal, target: WorkspaceTabTarget) {
  if (target.kind === "new_tab") {
    return null;
  }
  const targetIdentity = panelResourceKey(target);
  return findTabMatching(root, (tab) => panelResourceKey(tab.target) === targetIdentity) ?? null;
}

function updateExistingTabTarget(
  layout: WorkspaceLayout,
  tab: WorkspaceTab,
  target: WorkspaceTabTarget,
): WorkspaceLayout {
  if (workspaceTabTargetsEqual(tab.target, target)) {
    return layout;
  }
  return withNormalizedParentTabMap({
    ...layout,
    root: replaceTabInTree(asInternalNode(layout.root), {
      tabId: tab.tabId,
      nextTabId: tab.tabId,
      target,
      state: tab.state,
    }),
  });
}

export function openTabInLayoutFocused(input: OpenTabInLayoutInput): OpenTabInLayoutResult | null {
  const layout = asInternalLayout(input.layout);
  const existingTab = findExistingTabForTarget(layout.root, input.target);
  if (existingTab) {
    const nextLayout = updateExistingTabTarget(input.layout, existingTab, input.target);
    return {
      tabId: existingTab.tabId,
      layout: revealExistingTab({
        layout: nextLayout,
        tabId: existingTab.tabId,
        placement: input.placement,
        paneFocusHistory: input.paneFocusHistory,
      }),
    };
  }

  return insertNewTabIntoPane({
    ...input,
    createTabId: () => buildDeterministicWorkspaceTabId(input.target),
    focus: true,
  });
}

/** Always allocates an independent tab instance. */
export function createTabInLayout(input: CreateTabInLayoutInput): OpenTabInLayoutResult | null {
  return insertNewTabIntoPane({ ...input, focus: true });
}

/** Reveals an equivalent target, or creates it when absent. */
export function revealTargetInLayout(input: CreateTabInLayoutInput): OpenTabInLayoutResult | null {
  const existingTab = findExistingTabForTarget(asInternalLayout(input.layout).root, input.target);
  if (existingTab) {
    return {
      tabId: existingTab.tabId,
      layout: revealExistingTab({
        layout: updateExistingTabTarget(input.layout, existingTab, input.target),
        tabId: existingTab.tabId,
        placement: input.placement,
        paneFocusHistory: input.paneFocusHistory,
      }),
    };
  }
  return createTabInLayout({
    ...input,
    createTabId: () => buildDeterministicWorkspaceTabId(input.target),
  });
}

/**
 * Brings an already-open tab to the user. Only an explicit pane-local placement
 * relocates it; every other open finds it where the user last put it.
 */
function revealExistingTab(input: {
  layout: WorkspaceLayout;
  tabId: string;
  placement: WorkspaceTabPlacement;
  paneFocusHistory?: PaneTabFocusHistory;
}): WorkspaceLayout {
  if (input.placement.mode === "pane") {
    const currentPane = findPaneContainingTab(asInternalNode(input.layout.root), input.tabId);
    if (currentPane?.id !== input.placement.paneId) {
      const moved = moveTabToPaneInLayout({
        layout: input.layout,
        tabId: input.tabId,
        toPaneId: input.placement.paneId,
        paneFocusHistory: input.paneFocusHistory,
      });
      if (moved) {
        return moved;
      }
    }
  }
  return focusTabInLayout({ layout: input.layout, tabId: input.tabId }) ?? input.layout;
}

export function openTabInLayoutBackground(
  input: OpenTabInLayoutInput,
): OpenTabInLayoutResult | null {
  const layout = asInternalLayout(input.layout);
  const existingTab = findExistingTabForTarget(layout.root, input.target);
  if (existingTab) {
    return {
      tabId: existingTab.tabId,
      layout: updateExistingTabTarget(input.layout, existingTab, input.target),
    };
  }

  return insertNewTabIntoPane({
    ...input,
    createTabId: () => buildDeterministicWorkspaceTabId(input.target),
    focus: false,
  });
}

export function closeTabInLayout(input: CloseTabInLayoutInput): WorkspaceLayout | null {
  const internalLayout = asInternalLayout(input.layout);
  const pane = findPaneContainingTab(internalLayout.root, input.tabId);
  if (!pane) {
    return null;
  }
  const preserveEmptyPaneId =
    pane.id === DEFAULT_PANE_ID ||
    pane.id === input.explorerSidebarPaneId ||
    isLastVisibleOrdinaryPane(input.layout, pane.id, input.explorerSidebarPaneId)
      ? pane.id
      : null;

  const paneKeepsOtherTabs = pane.tabIds.length > 1;
  const closeSuccessorTabId = resolveTabDepartureSuccessor(
    paneKeepsOtherTabs ? "close" : "close-last-tab",
    {
      pane,
      departingTabId: input.tabId,
      openTabIds: new Set(collectAllTabs(internalLayout.root).map((tab) => tab.tabId)),
      parentTabIdByTabId: input.layout.parentTabIdByTabId,
    },
  );
  const fallbackPaneId = findNearestSiblingPaneId(internalLayout.root, pane.id);
  const nextRoot = detachTabFromTree(internalLayout.root, {
    tabId: input.tabId,
    preserveEmptyPaneId,
  }).root;
  const parentTabIdByTabId = normalizeParentTabMap({
    raw: input.layout.parentTabIdByTabId,
    openTabIds: new Set(collectAllTabs(nextRoot).map((tab) => tab.tabId)),
  });
  const nextFocusedPaneId = getFocusedPaneIdAfterTabClose({
    root: nextRoot,
    focusedPaneId: internalLayout.focusedPaneId,
    fallbackPaneId,
  });

  const nextLayout = {
    root: nextRoot,
    focusedPaneId: nextFocusedPaneId,
  };
  const nextLayoutWithParentMap = parentTabIdByTabId
    ? { ...nextLayout, parentTabIdByTabId }
    : nextLayout;

  if (closeSuccessorTabId && findPaneContainingTab(nextRoot, closeSuccessorTabId)) {
    const successorInput = { layout: nextLayoutWithParentMap, tabId: closeSuccessorTabId };
    const focusedLayout =
      (paneKeepsOtherTabs
        ? selectTabInPaneInLayout({ ...successorInput, paneId: pane.id })
        : focusTabInLayout(successorInput)) ?? nextLayoutWithParentMap;
    return parentTabIdByTabId ? { ...focusedLayout, parentTabIdByTabId } : focusedLayout;
  }

  return nextLayoutWithParentMap;
}

function isLastVisibleOrdinaryPane(
  layout: WorkspaceLayout,
  paneId: string,
  explorerSidebarPaneId: string | null | undefined,
): boolean {
  const ordinaryPanes = collectAllPanes(layout.root).filter(
    (pane) => pane.id !== explorerSidebarPaneId,
  );
  return ordinaryPanes.length === 1 && ordinaryPanes[0].id === paneId;
}

/**
 * Whether dismissing this pane would do anything — removing it, or hiding it if it
 * is the Explorer sidebar. A workspace always has somewhere to look, so the last pane the
 * user can see stays.
 *
 * Ask this *before* tearing down the pane's tabs. `closePaneInLayout` and
 * `setPaneHiddenInLayout` both refuse the same case, but they refuse at the end,
 * once the tabs are already gone. This is the same rule stated early enough to act
 * on, and it is the one both the affordance and the action read so they cannot drift.
 */
export function canDismissPaneInLayout(
  layout: WorkspaceLayout,
  paneId: string,
  explorerSidebarPaneId?: string | null,
): boolean {
  const pane = findPaneById(layout.root, paneId);
  if (!pane || pane.hidden === true) {
    return false;
  }
  return paneId === explorerSidebarPaneId
    ? collectAllPanes(layout.root).some((candidate) => candidate.id !== explorerSidebarPaneId)
    : !isLastVisibleOrdinaryPane(layout, paneId, explorerSidebarPaneId);
}

/**
 * Removes a pane outright, tabs and all. Callers own tab teardown (archiving
 * agents, killing terminals) before calling this; the layout only forgets them.
 *
 * The split tree cannot represent a workspace with nothing in it, so the last
 * visible ordinary pane never goes. The Explorer is identified separately so it
 * cannot satisfy that invariant on behalf of the workspace canvas.
 */
export function closePaneInLayout(input: ClosePaneInLayoutInput): WorkspaceLayout | null {
  const layout = asInternalLayout(input.layout);
  const panePath = findPanePathById(layout.root, input.paneId);
  if (!panePath) {
    return null;
  }
  if (isLastVisibleOrdinaryPane(input.layout, input.paneId, input.explorerSidebarPaneId)) {
    return null;
  }

  const fallbackPaneId = findNearestSiblingPaneId(layout.root, input.paneId);
  const nextRoot = removePaneByPath(layout.root, panePath);

  return withNormalizedParentTabMap({
    root: nextRoot,
    focusedPaneId: getFocusedPaneIdAfterTabClose({
      root: nextRoot,
      focusedPaneId: layout.focusedPaneId,
      fallbackPaneId,
      excludedPaneId: input.explorerSidebarPaneId,
    }),
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
  });
}

export function focusTabInLayout(input: FocusTabInLayoutInput): WorkspaceLayout | null {
  const layout = asInternalLayout(input.layout);
  const pane = findPaneContainingTab(layout.root, input.tabId);
  if (!pane) {
    return null;
  }

  if (
    pane.focusedTabId === input.tabId &&
    layout.focusedPaneId === pane.id &&
    pane.hidden !== true
  ) {
    return null;
  }

  return withNormalizedParentTabMap({
    root: focusTabInPane(layout.root, pane.id, input.tabId),
    focusedPaneId: pane.id,
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
  });
}

/** Selects a tab inside a host without making that host the workspace's focused pane. */
export function selectTabInPaneInLayout(
  input: SelectTabInPaneInLayoutInput,
): WorkspaceLayout | null {
  const layout = asInternalLayout(input.layout);
  const pane = findPaneById(layout.root, input.paneId);
  if (!pane?.tabIds.includes(input.tabId) || pane.focusedTabId === input.tabId) {
    return null;
  }
  return withNormalizedParentTabMap({
    root: focusTabInPane(layout.root, input.paneId, input.tabId),
    focusedPaneId: layout.focusedPaneId,
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
  });
}

export function retargetTabInLayout(
  input: RetargetTabInLayoutInput,
): RetargetTabInLayoutResult | null {
  const layout = asInternalLayout(input.layout);
  const pane = findPaneContainingTab(layout.root, input.tabId);
  if (!pane) {
    return null;
  }

  const currentTab = collectAllTabs(layout.root).find((tab) => tab.tabId === input.tabId) ?? null;
  if (currentTab && workspaceTabTargetsEqual(currentTab.target, input.target)) {
    return {
      layout: input.layout,
      tabId: input.tabId,
    };
  }

  const existingTargetTab =
    collectAllTabs(layout.root).find(
      (tab) => tab.tabId !== input.tabId && workspaceTabTargetsEqual(tab.target, input.target),
    ) ?? null;
  if (existingTargetTab) {
    const nextLayout =
      closeTabInLayout({
        layout: input.layout,
        tabId: input.tabId,
        explorerSidebarPaneId: input.explorerSidebarPaneId,
      }) ?? input.layout;
    return {
      layout:
        focusTabInLayout({
          layout: nextLayout,
          tabId: existingTargetTab.tabId,
        }) ?? nextLayout,
      tabId: existingTargetTab.tabId,
    };
  }

  const nextTabId =
    currentTab?.target.kind === "draft"
      ? input.tabId
      : buildDeterministicWorkspaceTabId(input.target);

  return {
    // Preserve draft-origin tab ids so draft->entity transitions keep the same
    // React key during the first render. Non-draft retargets must take the new
    // target identity immediately so local tab state cannot masquerade as the
    // previous agent/terminal/file.
    tabId: nextTabId,
    layout: withNormalizedParentTabMap({
      root: replaceTabInTree(layout.root, {
        tabId: input.tabId,
        nextTabId,
        target: input.target,
      }),
      focusedPaneId: layout.focusedPaneId,
      parentTabIdByTabId: input.layout.parentTabIdByTabId,
    }),
  };
}

/** Replaces one pane-local slot and never claims an equivalent tab elsewhere. */
export function replaceTabTargetInLayout(
  input: ReplaceTabTargetInLayoutInput,
): RetargetTabInLayoutResult | null {
  const layout = asInternalLayout(input.layout);
  if (!findPaneContainingTab(layout.root, input.tabId)) return null;
  const currentTab = collectAllTabs(layout.root).find((tab) => tab.tabId === input.tabId) ?? null;
  if (currentTab && workspaceTabTargetsEqual(currentTab.target, input.target)) {
    if (input.state === undefined) {
      return { layout: input.layout, tabId: input.tabId };
    }
    return {
      tabId: input.tabId,
      layout: withNormalizedParentTabMap({
        root: replaceTabInTree(layout.root, {
          tabId: input.tabId,
          nextTabId: input.tabId,
          target: input.target,
          state: input.state,
        }),
        focusedPaneId: layout.focusedPaneId,
        parentTabIdByTabId: input.layout.parentTabIdByTabId,
      }),
    };
  }
  let tabId = input.createTabId();
  // A same-kind replacement delivers new target props to the mounted panel instance.
  // Cross-kind replacement creates a new instance so local panel state cannot leak.
  if (
    currentTab?.target.kind === "new_tab" ||
    currentTab?.target.kind === "draft" ||
    currentTab?.target.kind === input.target.kind
  ) {
    tabId = input.tabId;
  } else if (input.target.kind === "draft") {
    tabId = buildDeterministicWorkspaceTabId(input.target);
  }
  const parentTabIdByTabId = transferReplacedTabParent({
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
    replacedTabId: input.tabId,
    replacementTabId: tabId,
  });
  let state: JsonValue | undefined;
  if (input.state !== undefined) {
    state = input.state;
  } else if (currentTab?.target.kind === input.target.kind) {
    state = currentTab.state;
  }
  return {
    tabId,
    layout: withNormalizedParentTabMap({
      root: replaceTabInTree(layout.root, {
        tabId: input.tabId,
        nextTabId: tabId,
        target: input.target,
        state,
      }),
      focusedPaneId: layout.focusedPaneId,
      parentTabIdByTabId,
    }),
  };
}

function transferReplacedTabParent(input: {
  parentTabIdByTabId?: Record<string, string>;
  replacedTabId: string;
  replacementTabId: string;
}): Record<string, string> | undefined {
  if (!input.parentTabIdByTabId) {
    return undefined;
  }
  const parentTabId = input.parentTabIdByTabId[input.replacedTabId];
  const renamed: Record<string, string> = {};
  for (const [childTabId, currentParentTabId] of Object.entries(input.parentTabIdByTabId)) {
    if (childTabId === input.replacedTabId) {
      continue;
    }
    renamed[childTabId] =
      currentParentTabId === input.replacedTabId ? input.replacementTabId : currentParentTabId;
  }
  if (parentTabId) {
    renamed[input.replacementTabId] =
      parentTabId === input.replacedTabId ? input.replacementTabId : parentTabId;
  }
  return Object.keys(renamed).length > 0 ? renamed : undefined;
}

export function setTabStateInLayout(input: {
  layout: WorkspaceLayout;
  tabId: string;
  state: JsonValue | undefined;
}): WorkspaceLayout | null {
  const layout = asInternalLayout(input.layout);
  const tab = collectAllTabs(layout.root).find((candidate) => candidate.tabId === input.tabId);
  if (!tab) return null;
  return withNormalizedParentTabMap({
    root: replaceTabInTree(layout.root, {
      tabId: tab.tabId,
      nextTabId: tab.tabId,
      target: tab.target,
      state: input.state,
    }),
    focusedPaneId: layout.focusedPaneId,
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
  });
}

export function convertDraftToAgentInLayout(
  input: ConvertDraftToAgentInLayoutInput,
): ConvertDraftToAgentInLayoutResult | null {
  const layout = asInternalLayout(input.layout);
  const currentTab = collectAllTabs(layout.root).find((tab) => tab.tabId === input.tabId) ?? null;
  if (!currentTab || currentTab.target.kind !== "draft") {
    return null;
  }

  const target: WorkspaceTabTarget = {
    kind: "agent",
    agentId: input.agentId,
  };
  const canonicalTabId = buildDeterministicWorkspaceTabId(target);
  const existingCanonicalTab =
    collectAllTabs(layout.root).find((tab) => tab.tabId === canonicalTabId) ?? null;

  if (existingCanonicalTab && existingCanonicalTab.tabId !== input.tabId) {
    const nextLayout =
      closeTabInLayout({
        layout: input.layout,
        tabId: input.tabId,
        explorerSidebarPaneId: input.explorerSidebarPaneId,
      }) ?? input.layout;
    return {
      layout:
        focusTabInLayout({
          layout: nextLayout,
          tabId: canonicalTabId,
        }) ?? nextLayout,
      tabId: canonicalTabId,
    };
  }

  return {
    tabId: canonicalTabId,
    layout: withNormalizedParentTabMap({
      root: replaceTabInTree(layout.root, {
        tabId: input.tabId,
        nextTabId: canonicalTabId,
        target,
      }),
      focusedPaneId: layout.focusedPaneId,
      parentTabIdByTabId: input.layout.parentTabIdByTabId,
    }),
  };
}

export function reorderFocusedPaneTabsInLayout(
  input: ReorderFocusedPaneTabsInLayoutInput,
): WorkspaceLayout | null {
  const layout = asInternalLayout(input.layout);
  if (!layout.focusedPaneId || !findPaneById(layout.root, layout.focusedPaneId)) {
    return null;
  }

  return withNormalizedParentTabMap({
    root: updatePaneInTree(layout.root, {
      paneId: layout.focusedPaneId,
      updater: (pane) => reorderTabsForPane({ pane, tabIds: input.tabIds }),
    }),
    focusedPaneId: layout.focusedPaneId,
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
  });
}

export function splitPaneInLayout(input: SplitPaneInLayoutInput): SplitPaneInLayoutResult | null {
  const layout = asInternalLayout(input.layout);
  if (!findPaneById(layout.root, input.targetPaneId)) {
    return null;
  }
  const sourcePane = findPaneContainingTab(layout.root, input.tabId);
  if (!sourcePane) {
    return null;
  }

  const replacementFocusedTabId = resolveTabDepartureSuccessor("relocate", {
    pane: sourcePane,
    departingTabId: input.tabId,
    openTabIds: new Set(collectAllTabs(layout.root).map((tab) => tab.tabId)),
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
    paneFocusHistory: input.paneFocusHistory,
  });

  const result = insertSplitInternal({
    root: layout.root,
    targetPaneId: input.targetPaneId,
    tabId: input.tabId,
    position: input.position,
    createNodeId: input.createNodeId,
    replacementFocusedTabId,
  });
  if (getTreeDepth(result.root) > input.maxTreeDepth) {
    return null;
  }

  return {
    paneId: result.newPaneId,
    layout: withNormalizedParentTabMap({
      root: result.root,
      focusedPaneId: result.newPaneId,
      parentTabIdByTabId: input.layout.parentTabIdByTabId,
    }),
  };
}

export function splitPaneEmptyInLayout(
  input: SplitPaneEmptyInLayoutInput,
): SplitPaneInLayoutResult | null {
  const layout = asInternalLayout(input.layout);
  if (!findPaneById(layout.root, input.targetPaneId)) {
    return null;
  }

  const newPaneId = input.createNodeId("pane");
  const nextRoot = placePaneBesideTarget({
    root: layout.root,
    targetPaneId: input.targetPaneId,
    paneNode: createPaneNode({ id: newPaneId, tabs: [createNewWorkspaceTab()] }),
    position: input.position,
    createNodeId: input.createNodeId,
  });

  if (getTreeDepth(nextRoot) > input.maxTreeDepth) {
    return null;
  }

  return {
    paneId: newPaneId,
    layout: withNormalizedParentTabMap({
      root: nextRoot,
      focusedPaneId: newPaneId,
      parentTabIdByTabId: input.layout.parentTabIdByTabId,
    }),
  };
}

/** Creates a full-height ordinary pane to the right of the complete workspace split tree. */
export function splitWorkspaceRootRightInLayout(
  input: SplitWorkspaceRootRightInLayoutInput,
): SplitPaneInLayoutResult | null {
  const layout = asInternalLayout(input.layout);
  const paneId = input.createNodeId("pane");
  const root = createGroupNode({
    id: input.createNodeId("group"),
    direction: "horizontal",
    children: [layout.root, createPaneNode({ id: paneId, tabs: [createNewWorkspaceTab()] })],
    sizes: [0.7, 0.3],
  });
  if (getTreeDepth(root) > input.maxTreeDepth) return null;
  return {
    paneId,
    layout: withNormalizedParentTabMap({
      root,
      focusedPaneId: paneId,
      parentTabIdByTabId: input.layout.parentTabIdByTabId,
    }),
  };
}

export function moveTabToPaneInLayout(input: MoveTabToPaneInLayoutInput): WorkspaceLayout | null {
  const layout = asInternalLayout(input.layout);
  const source = findTabWithPane(layout.root, input.tabId);
  const targetPane = findPaneById(layout.root, input.toPaneId);
  // The Explorer takes tabs while it is off screen: on a phone its pane is never shown.
  const targetRefusesTabs =
    targetPane?.hidden === true && targetPane.id !== input.explorerSidebarPaneId;
  if (!source || !targetPane || targetRefusesTabs) {
    return null;
  }

  const { pane: sourcePane, tab: sourceTab } = source;
  const isMovingSoleNewTab =
    sourcePane.id !== input.toPaneId &&
    sourcePane.tabIds.length === 1 &&
    sourceTab.target.kind === "new_tab";
  if (isMovingSoleNewTab && input.toPaneId !== input.explorerSidebarPaneId) {
    return sourcePane.id === input.explorerSidebarPaneId
      ? setPaneHiddenInLayout({ layout, paneId: sourcePane.id, hidden: true })
      : closePaneInLayout({
          layout,
          paneId: sourcePane.id,
          explorerSidebarPaneId: input.explorerSidebarPaneId,
        });
  }

  const replacementFocusedTabId =
    sourcePane.id === input.toPaneId
      ? null
      : resolveTabDepartureSuccessor("relocate", {
          pane: sourcePane,
          departingTabId: input.tabId,
          openTabIds: new Set(collectAllTabs(layout.root).map((tab) => tab.tabId)),
          parentTabIdByTabId: input.layout.parentTabIdByTabId,
          paneFocusHistory: input.paneFocusHistory,
        });

  const detached = detachTabFromTree(layout.root, {
    tabId: input.tabId,
    // Crossing into or out of Explorer cannot remove either host shell.
    preserveEmptyPaneId:
      sourcePane.id === input.toPaneId ||
      sourcePane.id === input.explorerSidebarPaneId ||
      input.toPaneId === input.explorerSidebarPaneId
        ? sourcePane.id
        : null,
    replacementFocusedTabId,
  });
  if (!detached.tab) {
    return null;
  }

  return withNormalizedParentTabMap({
    root: insertTabIntoPane(detached.root, {
      paneId: input.toPaneId,
      tab: detached.tab,
      focusTabId: input.tabId,
    }),
    focusedPaneId: input.toPaneId,
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
  });
}

export function focusPaneInLayout(input: FocusPaneInLayoutInput): WorkspaceLayout | null {
  const pane = findPaneById(input.layout.root, input.paneId);
  if (!pane) {
    return null;
  }
  if (input.layout.focusedPaneId === input.paneId && pane.hidden !== true) {
    return null;
  }
  return withNormalizedParentTabMap({
    root:
      pane.hidden === true
        ? updatePaneInTree(asInternalNode(input.layout.root), {
            paneId: input.paneId,
            updater: (currentPane) => ({ ...currentPane, hidden: undefined }),
          })
        : input.layout.root,
    focusedPaneId: input.paneId,
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
  });
}

export function setPaneHiddenInLayout(input: {
  layout: WorkspaceLayout;
  paneId: string;
  hidden: boolean;
}): WorkspaceLayout | null {
  const pane = findPaneById(input.layout.root, input.paneId);
  const isHidden = pane?.hidden === true;
  if (!pane || isHidden === input.hidden) {
    return null;
  }
  // A workspace always has somewhere to look. This is the single gate on hiding the
  // last visible pane — `hideExplorerSidebar` and `closePane` both land here, so neither
  // needs its own check, and `collectAllPanes` skipping hidden panes is what makes
  // "the only one left" mean visibly left.
  if (input.hidden && collectAllPanes(input.layout.root).length === 1) {
    return null;
  }

  const root = updatePaneInTree(asInternalNode(input.layout.root), {
    paneId: input.paneId,
    updater: (currentPane) => ({
      ...currentPane,
      hidden: input.hidden ? true : undefined,
    }),
  });
  const focusedPaneId =
    input.hidden && input.layout.focusedPaneId === input.paneId
      ? (collectAllPanes(root)[0]?.id ?? null)
      : input.layout.focusedPaneId;

  return withNormalizedParentTabMap({
    root,
    focusedPaneId,
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
  });
}

export function resizeSplitInLayout(input: ResizeSplitInLayoutInput): WorkspaceLayout {
  const layout = asInternalLayout(input.layout);
  return withNormalizedParentTabMap({
    root: updateGroupSizesInTree(layout.root, {
      groupId: input.groupId,
      sizes: input.sizes,
    }),
    focusedPaneId: layout.focusedPaneId,
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
  });
}

export function reorderPaneTabsInLayout(
  input: ReorderPaneTabsInLayoutInput,
): WorkspaceLayout | null {
  const layout = asInternalLayout(input.layout);
  if (!findPaneById(layout.root, input.paneId)) {
    return null;
  }

  return withNormalizedParentTabMap({
    root: updatePaneInTree(layout.root, {
      paneId: input.paneId,
      updater: (pane) => reorderTabsForPane({ pane, tabIds: input.tabIds }),
    }),
    focusedPaneId: layout.focusedPaneId,
    parentTabIdByTabId: input.layout.parentTabIdByTabId,
  });
}

function normalizeStringSet(values: Iterable<string>): Set<string> {
  const next = new Set<string>();
  for (const value of values) {
    const normalized = trimNonEmpty(value);
    if (normalized) {
      next.add(normalized);
    }
  }
  return next;
}

function normalizeParentTabMap(input: {
  raw: unknown;
  openTabIds: ReadonlySet<string>;
}): Record<string, string> | undefined {
  if (!input.raw || typeof input.raw !== "object" || Array.isArray(input.raw)) {
    return undefined;
  }

  const next: Record<string, string> = {};
  for (const [rawChildId, rawParentId] of Object.entries(input.raw)) {
    const childId = trimNonEmpty(rawChildId);
    const parentId = trimNonEmpty(typeof rawParentId === "string" ? rawParentId : null);
    if (
      !childId ||
      !parentId ||
      childId === parentId ||
      !input.openTabIds.has(childId) ||
      !input.openTabIds.has(parentId)
    ) {
      continue;
    }
    next[childId] = parentId;
  }

  return Object.keys(next).length > 0 ? next : undefined;
}

function normalizeLayoutParentTabMap(layout: WorkspaceLayout): Record<string, string> | undefined {
  return normalizeParentTabMap({
    raw: layout.parentTabIdByTabId,
    openTabIds: new Set(collectAllTabs(layout.root).map((tab) => tab.tabId)),
  });
}

function withNormalizedParentTabMap(layout: WorkspaceLayout): WorkspaceLayout {
  const parentTabIdByTabId = normalizeLayoutParentTabMap(layout);
  return parentTabIdByTabId
    ? { ...layout, parentTabIdByTabId }
    : { root: layout.root, focusedPaneId: layout.focusedPaneId };
}

function getFocusedPaneIdAfterTabClose(input: {
  root: SplitNode;
  focusedPaneId: string | null;
  fallbackPaneId: string | null;
  excludedPaneId?: string | null;
}): string | null {
  if (input.focusedPaneId === null) {
    return null;
  }
  return (
    (input.focusedPaneId !== input.excludedPaneId
      ? findPaneById(input.root, input.focusedPaneId)?.id
      : null) ??
    (input.fallbackPaneId && input.fallbackPaneId !== input.excludedPaneId
      ? findPaneById(input.root, input.fallbackPaneId)?.id
      : null) ??
    collectAllPanes(input.root).find((pane) => pane.id !== input.excludedPaneId)?.id ??
    DEFAULT_PANE_ID
  );
}

function isEntityTarget(
  target: WorkspaceTabTarget,
): target is Extract<WorkspaceTabTarget, { kind: "agent" | "terminal" }> {
  return target.kind === "agent" || target.kind === "terminal";
}

function isAgentTab(
  tab: WorkspaceTab,
): tab is WorkspaceTab & { target: { kind: "agent"; agentId: string } } {
  return tab.target.kind === "agent";
}

function isTerminalTab(
  tab: WorkspaceTab,
): tab is WorkspaceTab & { target: { kind: "terminal"; terminalId: string } } {
  return tab.target.kind === "terminal";
}

function isAgentPluginTab(tab: WorkspaceTab): tab is WorkspaceTab & {
  target: Extract<WorkspaceTabTarget, { kind: "plugin"; context: "agent" }>;
} {
  return tab.target.kind === "plugin" && tab.target.context === "agent";
}

function openEntityTabWithoutFocusing(input: {
  layout: WorkspaceLayout;
  target: WorkspaceTabTarget;
  explorerSidebarPaneId: string | null;
  reservedTabIds: ReadonlySet<string> | undefined;
}): WorkspaceLayout {
  return (
    insertNewTabIntoPane({
      layout: input.layout,
      target: input.target,
      now: Date.now(),
      placement: AMBIENT_PLACEMENT,
      explorerSidebarPaneId: input.explorerSidebarPaneId,
      reservedTabIds: input.reservedTabIds,
      createTabId: () => buildDeterministicWorkspaceTabId(input.target),
      focus: false,
    })?.layout ?? input.layout
  );
}

interface EntityTabGroup {
  target: WorkspaceTabTarget;
  tabs: WorkspaceTab[];
}

function applyPinnedAndHidden(input: {
  baseAgentIds: Set<string>;
  pinnedAgentIds: Set<string>;
  hiddenAgentIds: Set<string>;
}): Set<string> {
  const { baseAgentIds, pinnedAgentIds, hiddenAgentIds } = input;
  const result = new Set([...baseAgentIds, ...pinnedAgentIds]);
  for (const agentId of hiddenAgentIds) {
    result.delete(agentId);
  }
  return result;
}

function buildEntityTabGroups(initialTabs: WorkspaceTab[]): Map<string, EntityTabGroup> {
  const entityGroups = new Map<string, EntityTabGroup>();
  for (const tab of initialTabs) {
    if (!isEntityTarget(tab.target)) {
      continue;
    }
    const canonicalTarget = normalizeWorkspaceTabTarget(tab.target);
    if (!canonicalTarget) {
      continue;
    }
    const canonicalTabId = buildDeterministicWorkspaceTabId(canonicalTarget);
    const currentGroup = entityGroups.get(canonicalTabId);
    if (currentGroup) {
      currentGroup.tabs.push(tab);
      continue;
    }
    entityGroups.set(canonicalTabId, {
      target: canonicalTarget,
      tabs: [tab],
    });
  }
  return entityGroups;
}

function collapseStaleEntityTabs(input: {
  layout: WorkspaceLayout;
  snapshot: WorkspaceTabSnapshot;
  activeAgentIds: Set<string>;
  visibleAgentIds: Set<string>;
  knownTerminalIds: Set<string>;
  pendingTerminalIds: Set<string>;
  explorerSidebarPaneId: string | null;
  isTabModified: (tabId: string) => boolean;
}): WorkspaceLayout {
  const {
    snapshot,
    activeAgentIds,
    visibleAgentIds,
    knownTerminalIds,
    pendingTerminalIds,
    isTabModified,
  } = input;
  let nextLayout = input.layout;
  for (const tab of collectAllTabs(nextLayout.root)) {
    const staleAgentTab =
      isAgentTab(tab) && snapshot.agentsHydrated && !visibleAgentIds.has(tab.target.agentId);
    // Agent-bound plugin panels close once their agent is no longer active or pinned.
    // Keep panels holding unsaved work so the user can decide whether to discard it.
    const stalePluginAgentTab =
      snapshot.agentsHydrated &&
      isAgentPluginTab(tab) &&
      !activeAgentIds.has(tab.target.agentId) &&
      !visibleAgentIds.has(tab.target.agentId) &&
      !isTabModified(tab.tabId);
    if (stalePluginAgentTab || staleAgentTab) {
      nextLayout =
        closeTabInLayout({
          layout: nextLayout,
          tabId: tab.tabId,
          explorerSidebarPaneId: input.explorerSidebarPaneId,
        }) ?? nextLayout;
    }
    if (
      isTerminalTab(tab) &&
      snapshot.terminalsHydrated &&
      !knownTerminalIds.has(tab.target.terminalId) &&
      !pendingTerminalIds.has(tab.target.terminalId)
    ) {
      nextLayout =
        closeTabInLayout({
          layout: nextLayout,
          tabId: tab.tabId,
          explorerSidebarPaneId: input.explorerSidebarPaneId,
        }) ?? nextLayout;
    }
  }
  return nextLayout;
}

function addMissingEntityTabs(input: {
  layout: WorkspaceLayout;
  autoOpenAgentIds: Set<string>;
  representedAgentIds: Set<string>;
  standaloneTerminalIds: Set<string>;
  pendingTerminalIds: Set<string>;
  hasActivePendingTerminalCreate: boolean;
  hasActivePendingDraftCreate: boolean;
  explorerSidebarPaneId: string | null;
  reservedTabIds: ReadonlySet<string> | undefined;
}): WorkspaceLayout {
  const {
    autoOpenAgentIds,
    representedAgentIds,
    standaloneTerminalIds,
    pendingTerminalIds,
    hasActivePendingTerminalCreate,
    hasActivePendingDraftCreate,
    explorerSidebarPaneId,
  } = input;
  let nextLayout = input.layout;
  const currentEntityTabs = collectAllTabs(nextLayout.root);
  const currentAgentIds = new Set(
    currentEntityTabs.filter(isAgentTab).map((tab) => tab.target.agentId),
  );
  const currentTerminalIds = new Set(
    currentEntityTabs.filter(isTerminalTab).map((tab) => tab.target.terminalId),
  );

  // The snapshot lists agents in creation order, so new tabs keep that order.
  for (const agentId of autoOpenAgentIds) {
    if (currentAgentIds.has(agentId)) {
      continue;
    }
    if (hasActivePendingDraftCreate && !representedAgentIds.has(agentId)) {
      continue;
    }
    nextLayout = openEntityTabWithoutFocusing({
      layout: nextLayout,
      target: { kind: "agent", agentId },
      explorerSidebarPaneId,
      reservedTabIds: input.reservedTabIds,
    });
    currentAgentIds.add(agentId);
  }

  const sortedTerminalIds = [...standaloneTerminalIds].sort();
  if (!hasActivePendingTerminalCreate) {
    for (const terminalId of sortedTerminalIds) {
      if (currentTerminalIds.has(terminalId) || pendingTerminalIds.has(terminalId)) {
        continue;
      }
      nextLayout = openEntityTabWithoutFocusing({
        layout: nextLayout,
        target: { kind: "terminal", terminalId },
        explorerSidebarPaneId,
        reservedTabIds: input.reservedTabIds,
      });
      currentTerminalIds.add(terminalId);
    }
  }
  return nextLayout;
}

export function reconcileWorkspaceTabs(
  state: WorkspaceTabReconcileState,
  snapshot: WorkspaceTabSnapshot,
): WorkspaceTabReconcileState {
  let nextLayout = state.layout;
  const originalFocusedTabId =
    findPaneById(nextLayout.root, nextLayout.focusedPaneId)?.focusedTabId ?? null;
  let reconciledFocusedTabId = originalFocusedTabId;
  const hiddenAgentIds = new Set(state.hiddenAgentIds ?? []);
  const activeAgentIds = normalizeStringSet(snapshot.activeAgentIds);
  const autoOpenAgentIds = normalizeStringSet(snapshot.autoOpenAgentIds);
  // Explicit opens survive absent directory entries, but not known foreign ownership.
  // Once an agent joins this workspace's active directory, normal archive rules apply.
  const pinnedAgentIds = new Set(
    [...(state.pinnedAgentIds ?? [])].filter((agentId) => {
      if (!snapshot.agentsHydrated) {
        return true;
      }
      return !activeAgentIds.has(agentId) && !snapshot.foreignAgentIds?.has(agentId);
    }),
  );
  const standaloneTerminalIds = normalizeStringSet(snapshot.standaloneTerminalIds);
  const knownTerminalIds = snapshot.knownTerminalIds
    ? normalizeStringSet(snapshot.knownTerminalIds)
    : standaloneTerminalIds;
  const pendingTerminalIds = normalizeStringSet(snapshot.pendingTerminalIds ?? []);
  const visibleAgentIds = applyPinnedAndHidden({
    baseAgentIds: activeAgentIds,
    pinnedAgentIds,
    hiddenAgentIds,
  });
  const autoOpenSet = applyPinnedAndHidden({
    baseAgentIds: autoOpenAgentIds,
    pinnedAgentIds,
    hiddenAgentIds,
  });

  const initialTabs = collectAllTabs(nextLayout.root);
  const representedAgentIds = new Set(
    initialTabs.filter(isAgentTab).map((tab) => tab.target.agentId),
  );

  const entityGroups = buildEntityTabGroups(initialTabs);

  for (const [canonicalTabId, group] of entityGroups) {
    const keeper = group.tabs.find((tab) => tab.tabId === canonicalTabId) ?? group.tabs[0] ?? null;
    if (!keeper) {
      continue;
    }
    if (group.tabs.some((tab) => tab.tabId === originalFocusedTabId)) {
      reconciledFocusedTabId = keeper.tabId;
    }
    if (!workspaceTabTargetsEqual(keeper.target, group.target)) {
      nextLayout = withNormalizedParentTabMap({
        root: replaceTabInTree(asInternalLayout(nextLayout).root, {
          tabId: keeper.tabId,
          nextTabId: keeper.tabId,
          target: group.target,
        }),
        focusedPaneId: nextLayout.focusedPaneId,
        parentTabIdByTabId: nextLayout.parentTabIdByTabId,
      });
    }
    for (const tab of group.tabs) {
      if (tab.tabId === keeper.tabId) {
        continue;
      }
      nextLayout =
        closeTabInLayout({
          layout: nextLayout,
          tabId: tab.tabId,
          explorerSidebarPaneId: state.explorerSidebarPaneId,
        }) ?? nextLayout;
    }
  }

  nextLayout = collapseStaleEntityTabs({
    layout: nextLayout,
    snapshot,
    activeAgentIds,
    visibleAgentIds,
    knownTerminalIds,
    pendingTerminalIds,
    explorerSidebarPaneId: state.explorerSidebarPaneId,
    isTabModified: state.isTabModified,
  });

  nextLayout = addMissingEntityTabs({
    layout: nextLayout,
    autoOpenAgentIds: autoOpenSet,
    representedAgentIds,
    standaloneTerminalIds,
    pendingTerminalIds,
    hasActivePendingTerminalCreate: snapshot.hasActivePendingTerminalCreate ?? false,
    hasActivePendingDraftCreate: snapshot.hasActivePendingDraftCreate ?? false,
    explorerSidebarPaneId: state.explorerSidebarPaneId,
    reservedTabIds: state.reservedTabIds,
  });

  if (reconciledFocusedTabId) {
    nextLayout =
      focusTabInLayout({
        layout: nextLayout,
        tabId: reconciledFocusedTabId,
      }) ?? nextLayout;
  }

  return {
    ...state,
    layout: nextLayout,
    pinnedAgentIds,
  };
}
