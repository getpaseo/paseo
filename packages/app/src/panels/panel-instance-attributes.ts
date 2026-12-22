import type { PluginTab } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useStableEvent } from "@/hooks/use-stable-event";
import { usePaneContext, usePaneTabState } from "@/panels/pane-context";
import type { WorkspaceRef } from "@/workspace/ref";

export interface PanelInstanceIdentity {
  workspace: WorkspaceRef;
  tabId: string;
}

export interface PanelInstanceAttributes {
  modified: boolean;
  title?: string;
  suspendPendingSave?: () => () => void;
}

const DEFAULT_ATTRIBUTES: PanelInstanceAttributes = { modified: false };
const attributesByPanel = new Map<string, PanelInstanceAttributes>();
const listenersByPanel = new Map<string, Set<() => void>>();
const allListeners = new Set<() => void>();
let attributesRevision = 0;

export function normalizePanelTitle(title: string | null | undefined): string | undefined {
  const trimmed = title?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizePanelAttributes(attributes: PanelInstanceAttributes): PanelInstanceAttributes {
  const title = normalizePanelTitle(attributes.title);
  const next: PanelInstanceAttributes = { modified: attributes.modified };
  if (title !== undefined) {
    next.title = title;
  }
  if (attributes.modified && attributes.suspendPendingSave !== undefined) {
    next.suspendPendingSave = attributes.suspendPendingSave;
  }
  return next;
}

function buildWorkspacePanelKey(workspaceKey: string, tabId: string): string {
  return `${workspaceKey}:${tabId}`;
}

export function buildPanelInstanceKey(identity: PanelInstanceIdentity): string {
  return buildWorkspacePanelKey(identity.workspace.key, identity.tabId);
}

/** Looks a panel up by the workspace key the layout store uses. */
export function getWorkspacePanelAttributes(
  workspaceKey: string,
  tabId: string,
): PanelInstanceAttributes {
  return attributesByPanel.get(buildWorkspacePanelKey(workspaceKey, tabId)) ?? DEFAULT_ATTRIBUTES;
}

export function getPanelInstanceAttributes(
  identity: PanelInstanceIdentity,
): PanelInstanceAttributes {
  return attributesByPanel.get(buildPanelInstanceKey(identity)) ?? DEFAULT_ATTRIBUTES;
}

export function setPanelInstanceAttributes(
  identity: PanelInstanceIdentity,
  attributes: PanelInstanceAttributes,
): void {
  const key = buildPanelInstanceKey(identity);
  const previous = attributesByPanel.get(key) ?? DEFAULT_ATTRIBUTES;
  const next = normalizePanelAttributes(attributes);
  if (
    previous.modified === next.modified &&
    previous.title === next.title &&
    previous.suspendPendingSave === next.suspendPendingSave
  ) {
    return;
  }
  if (next.modified || next.title !== undefined) attributesByPanel.set(key, next);
  else attributesByPanel.delete(key);
  attributesRevision += 1;
  for (const listener of listenersByPanel.get(key) ?? []) listener();
  for (const listener of allListeners) listener();
}

/** Calls back when any panel's attributes change. */
export function subscribeAllPanelInstanceAttributes(listener: () => void): () => void {
  allListeners.add(listener);
  return () => {
    allListeners.delete(listener);
  };
}

export function useModifiedPanelTabIds(input: {
  workspace: WorkspaceRef;
  tabIds: string[];
}): Set<string> {
  const revision = useSyncExternalStore(
    subscribeAllPanelInstanceAttributes,
    () => attributesRevision,
    () => attributesRevision,
  );
  return useMemo(() => {
    void revision;
    return new Set(
      input.tabIds.filter(
        (tabId) =>
          getPanelInstanceAttributes({
            workspace: input.workspace,
            tabId,
          }).modified,
      ),
    );
  }, [input.tabIds, input.workspace, revision]);
}

export function subscribePanelInstanceAttributes(
  identity: PanelInstanceIdentity,
  listener: () => void,
): () => void {
  const key = buildPanelInstanceKey(identity);
  const listeners = listenersByPanel.get(key) ?? new Set<() => void>();
  listeners.add(listener);
  listenersByPanel.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByPanel.delete(key);
  };
}

export function usePanelInstanceAttributes({
  workspace,
  tabId,
}: PanelInstanceIdentity): PanelInstanceAttributes {
  const subscribe = useCallback(
    (listener: () => void) => subscribePanelInstanceAttributes({ workspace, tabId }, listener),
    [tabId, workspace],
  );
  const getSnapshot = useCallback(
    () => getPanelInstanceAttributes({ workspace, tabId }),
    [tabId, workspace],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function usePublishPanelInstanceAttributes(attributes: PanelInstanceAttributes): void {
  const { workspace, tabId } = usePaneContext();
  const modified = attributes.modified;
  const title = normalizePanelTitle(attributes.title);
  const suspendPendingSave = attributes.suspendPendingSave;
  useEffect(() => {
    const identity = { workspace, tabId };
    setPanelInstanceAttributes(identity, { modified, title, suspendPendingSave });
    return () => setPanelInstanceAttributes(identity, DEFAULT_ATTRIBUTES);
  }, [modified, suspendPendingSave, tabId, title, workspace]);
}

const componentMountKeys = new WeakMap<object, number>();
let nextComponentMountKey = 1;

/** Returns a stable numeric React key for a component function/object identity. */
export function getComponentMountKey(component: object): number {
  let key = componentMountKeys.get(component);
  if (key === undefined) {
    key = nextComponentMountKey++;
    componentMountKeys.set(component, key);
  }
  return key;
}

/**
 * Publishes tab state (`modified` and `title`) for the current pane tab and resets it on unmount.
 *
 * The returned tab is a new object only when `tabId` or `state` changes, so a component that reads
 * `tab.state` re-renders on every write. `setTitle`, `setModified`, and `setState` never change
 * identity, so a plugin can destructure them and list them as effect dependencies.
 */
export function usePanelTab(options?: {
  suspendPendingSave?: () => () => void;
  /** Called when the panel reports its changes saved, not when it unmounts. */
  onSaved?: () => void;
}): PluginTab {
  const { tabId, commands } = usePaneContext();
  const state = usePaneTabState();
  const setState = useStableEvent(commands.setCurrentTabState);
  const [modified, setModified] = useState(false);
  const onSaved = useStableEvent(() => options?.onSaved?.());
  const wasModified = useRef(false);
  useEffect(() => {
    const saved = wasModified.current && !modified;
    wasModified.current = modified;
    if (saved) onSaved();
  }, [modified, onSaved]);
  const [title, setTitleState] = useState<string | undefined>(undefined);
  const setTitle = useCallback((nextTitle: string | null) => {
    setTitleState(normalizePanelTitle(nextTitle));
  }, []);
  usePublishPanelInstanceAttributes({
    modified,
    title,
    suspendPendingSave: options?.suspendPendingSave,
  });
  return useMemo<PluginTab>(
    () => ({
      id: tabId,
      setModified,
      setTitle,
      state,
      setState,
    }),
    [setState, setTitle, state, tabId],
  );
}
