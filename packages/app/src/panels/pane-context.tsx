import React, { createContext, useContext, type ReactNode } from "react";
import invariant from "tiny-invariant";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceFileOpenRequest } from "@/workspace/file-open";
import type { OpenInSidePaneSource } from "@/workspace-tabs/open-beside";
import type { PaneHost } from "@/panels/panel-manifest";
import type { WorkspaceRef } from "@/workspace/ref";

/** What a panel can ask of its pane. One object for as long as the tab stays in its pane. */
export interface PaneCommands {
  openTab: (target: WorkspaceTabTarget) => void;
  openPreferredTarget: (target: WorkspaceTabTarget, source: OpenInSidePaneSource) => void;
  openTargetToSide?: (target: WorkspaceTabTarget) => void;
  closeCurrentTab: () => void;
  retargetCurrentTab: (target: WorkspaceTabTarget) => void;
  setCurrentTabState: (state: JsonValue) => void;
  openFileInWorkspace: (request: WorkspaceFileOpenRequest) => void;
  openImportSheet: () => void;
}

/**
 * Which pane tab a component is in. Nothing here changes while the tab stays in its pane; what
 * does change has its own hook (`usePaneTarget`, `usePaneTabState`, `usePanelRevision`), so a
 * write to one tab's state re-renders only the components that read it.
 */
export interface PaneContextValue {
  workspace: WorkspaceRef;
  tabId: string;
  /** Null in a sheet, which is over the panes rather than one of them. */
  paneId: string | null;
  host: PaneHost;
  commands: PaneCommands;
}

export interface PaneFocusContextValue {
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  isInteractive: boolean;
  focusPane: () => void;
}

const PaneContext = createContext<PaneContextValue | null>(null);
const PaneTargetContext = createContext<WorkspaceTabTarget | null>(null);
const PaneTabStateContext = createContext<JsonValue | undefined>(undefined);
const PanelRevisionContext = createContext(0);
const PaneFocusContext = createContext<PaneFocusContextValue | null>(null);
const noopFocusPane = () => {};

export function createPaneFocusContextValue(input: {
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  onFocusPane?: () => void;
}): PaneFocusContextValue {
  return {
    isWorkspaceFocused: input.isWorkspaceFocused,
    isPaneFocused: input.isPaneFocused,
    isInteractive: input.isWorkspaceFocused && input.isPaneFocused,
    focusPane: input.onFocusPane ?? noopFocusPane,
  };
}

export function PaneProvider({
  value,
  target,
  state,
  panelRevision = 0,
  children,
}: {
  value: PaneContextValue;
  target: WorkspaceTabTarget;
  state?: JsonValue;
  panelRevision?: number;
  children: ReactNode;
}) {
  return (
    <PaneContext.Provider value={value}>
      <PaneTargetContext.Provider value={target}>
        <PaneTabStateContext.Provider value={state}>
          <PanelRevisionContext.Provider value={panelRevision}>
            {children}
          </PanelRevisionContext.Provider>
        </PaneTabStateContext.Provider>
      </PaneTargetContext.Provider>
    </PaneContext.Provider>
  );
}

export function PaneFocusProvider({
  value,
  children,
}: {
  value: PaneFocusContextValue;
  children: ReactNode;
}) {
  return <PaneFocusContext.Provider value={value}>{children}</PaneFocusContext.Provider>;
}

export function useEnclosingPane(): PaneContextValue | null {
  return useContext(PaneContext);
}

export function usePaneContext(): PaneContextValue {
  const value = useContext(PaneContext);
  invariant(value, "PaneContext is required");
  return value;
}

/** What the pane's tab shows. */
export function usePaneTarget(): WorkspaceTabTarget {
  const target = useContext(PaneTargetContext);
  invariant(target, "PaneContext is required");
  return target;
}

/** What the pane's tab saved with `setCurrentTabState`. */
export function usePaneTabState(): JsonValue | undefined {
  return useContext(PaneTabStateContext);
}

/** Counts the requests to show the tab's target again, including an unchanged one. */
export function usePanelRevision(): number {
  return useContext(PanelRevisionContext);
}

/** The host of the pane around this component, or null on a screen with no panes. */
export function usePaneHost(): PaneHost | null {
  return useContext(PaneContext)?.host ?? null;
}

/** The pane tab around this component, or null on a screen with no panes. */
export function useEnclosingPaneTab(): {
  workspace: WorkspaceRef;
  target: WorkspaceTabTarget;
} | null {
  const pane = useContext(PaneContext);
  const target = useContext(PaneTargetContext);
  return pane && target ? { workspace: pane.workspace, target } : null;
}

export function usePaneFocus(): PaneFocusContextValue {
  const value = useContext(PaneFocusContext);
  invariant(value, "PaneFocusContext is required");
  return value;
}

/** The focus of the pane around this component, or null on a screen with no panes. */
export function useEnclosingPaneFocus(): PaneFocusContextValue | null {
  return useContext(PaneFocusContext);
}
