import { createContext, useContext, type ReactNode } from "react";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/shim/with-selector";
import type { PluginPanelLocation } from "./contracts.js";
import { shallowEqual } from "./shallow.js";

/**
 * A workspace's panes and tabs on this client. One per workspace, stable for the installation.
 * Commands arrange the workspace and never change the screen the user is on. For a workspace that
 * is not on screen, they do not open or close what is.
 *
 * Every command throws `PluginWorkspaceUnavailableError` when the client does not know the
 * workspace on the plugin's host. `get` returns an empty state then.
 */
export interface PluginWorkspaceLayout {
  readonly workspaceId: string;

  /**
   * Opens a registered panel. With `intent: "reveal"` (default) or `"background"`, an open tab with
   * the same panel and `identity` key is reused: its `params` are updated in place and its
   * `revision` is incremented while preserving `tab.state`. `placement` decides where a new tab goes.
   *
   * Throws for a panel that is not registered, `params` that fail the panel's schema or are not a
   * flat record of `string | number | undefined` values, a placement the panel does not allow, or a
   * pane that does not exist.
   */
  open(target: PluginPanelTarget, options?: PluginOpenTabOptions): PluginTabLocation;
  /** Does nothing when no tab has this id. */
  focus(tabId: string): void;
  /**
   * Asks the user first when the tab reports unsaved work, as the close button does. Does nothing
   * when no tab has this id.
   */
  close(tabId: string): void;
  /**
   * Moves an open tab. Throws for a tab that is not open, a placement the tab's panel does not
   * allow, or a pane that does not exist. Moving a tab into a hidden Explorer leaves it hidden.
   */
  move(tabId: string, placement: PluginTabPlacement): PluginTabLocation;
  /**
   * Removes an ordinary pane and its tabs, asking what the UI asks first; hides the Explorer. Does
   * nothing when no pane has this id, or when it is the only pane left.
   */
  closePane(paneId: string): void;

  readonly explorer: {
    show(): void;
    hide(): void;
    toggle(): void;
  };

  /** Returns the same object until the layout changes. */
  get(): PluginWorkspaceLayoutState;
  /**
   * Calls `listener` after the state `get` returns changes. Returns the unsubscribe function.
   * Paseo releases what is left when the plugin stops.
   */
  subscribe(listener: (event: PluginWorkspaceLayoutEvent) => void): () => void;
}

/** What happened to the layout. Switch on `type`; later versions may add fields. */
export interface PluginWorkspaceLayoutEvent {
  type: "changed";
}

export interface PluginWorkspaceLayoutState {
  /** Visible panes in reading order. The Explorer is a pane of kind `explorer` while shown. */
  readonly panes: readonly PluginPane[];
  /** Every open tab, including tabs of a hidden Explorer. */
  readonly tabs: readonly PluginLayoutTab[];
  /** A main pane. The Explorer never takes focus; read its `activeTabId` for what it shows. */
  readonly focusedPaneId: string | null;
  /** The focused pane's active tab, or the tab shown over the workspace on a phone. */
  readonly focusedTabId: string | null;
  /** On a phone, the app's one Explorer overlay, whichever workspace is on screen. */
  readonly explorer: { readonly visible: boolean };
}

export interface PluginPane {
  readonly id: string;
  readonly kind: "main" | "explorer";
  readonly tabIds: readonly string[];
  readonly activeTabId: string | null;
}

export interface PluginLayoutTab {
  readonly id: string;
  /** Null for a tab shown over the workspace on a phone. */
  readonly paneId: string | null;
  /** Always qualified: `paseo/file`, `my-plugin/review`. */
  readonly panelId: string;
  /** Read-only caller-supplied params and hints stored on this tab (undefined fields omitted). */
  readonly params: PluginPanelTargetParams;
  /** Where this tab's panel may live, from its registration. */
  readonly locations: readonly PluginPanelLocation[];
  readonly title: string;
  /** The tab reports unsaved work. */
  readonly modified: boolean;
}

export interface PluginTabLocation {
  readonly tabId: string;
  /** Null for a tab shown over the workspace on a phone. */
  readonly paneId: string | null;
}

/** A registered panel and the params that identify one instance of it. */
export interface PluginPanelTarget {
  /**
   * `<pluginId>/<panelId>`. `paseo/...` names one of Paseo's own panels. A bare id is the calling
   * plugin's own panel.
   */
  panelId: string;
  params?: PluginPanelTargetParams;
}

/**
 * Flat, primitive caller-supplied params for opening a panel.
 * Values must be `string`, finite `number`, or `undefined` so tab targets persist cleanly.
 */
export type PluginPanelTargetParams = Readonly<Record<string, string | number | undefined>>;

/**
 * Where a tab goes. On phones and touch tablets, which have no splits, `pane`, `beside` and `split`
 * mean the main pane.
 */
export type PluginTabPlacement =
  /** The default. A panel that cannot live in the focused pane goes to its first location. */
  | { type: "focused" }
  | { type: "pane"; paneId: string }
  /** The side pane, created on first use. */
  | { type: "beside" }
  /**
   * A new pane next to `paneId`. `size` is its share of that pane's space, 0.1 to 0.9. Without it,
   * the split is sized as one made in the UI.
   */
  | { type: "split"; paneId: string; side: "left" | "right" | "top" | "bottom"; size?: number }
  | { type: "explorer" };

export interface PluginOpenTabOptions {
  placement?: PluginTabPlacement;
  /**
   * `reveal` (default) reuses an open tab and focuses it. `background` does the same without taking
   * focus. `new` always adds a tab; for panels that allow one tab per identity, such as an agent's
   * chat, it behaves as `reveal`.
   */
  intent?: "reveal" | "background" | "new";
}

/** The client does not know this workspace on the plugin's host. */
export class PluginWorkspaceUnavailableError extends Error {
  constructor(message = "The workspace is not available on this client.") {
    super(message);
    this.name = "PluginWorkspaceUnavailableError";
  }
}

export interface PluginWorkspaceLayoutSource {
  /** The same handle for the same workspace id. */
  layout(workspaceId: string): PluginWorkspaceLayout;
}

const PluginWorkspaceLayoutContext = createContext<PluginWorkspaceLayoutSource | null>(null);

export function usePluginWorkspaceLayoutSource(): PluginWorkspaceLayoutSource | null {
  return useContext(PluginWorkspaceLayoutContext);
}

export function PluginWorkspaceLayoutProvider({
  children,
  source,
}: {
  children: ReactNode;
  source: PluginWorkspaceLayoutSource;
}) {
  return (
    <PluginWorkspaceLayoutContext.Provider value={source}>
      {children}
    </PluginWorkspaceLayoutContext.Provider>
  );
}

function subscribeNever() {
  return () => {};
}

/**
 * The layout of a workspace on the plugin's host. Without a selector, the handle. With one, what it
 * selects from the state, re-rendering when that changes (compared shallowly).
 */
export function useWorkspaceLayout(workspaceId: string): PluginWorkspaceLayout;
export function useWorkspaceLayout<Selection>(
  workspaceId: string,
  selector: (state: PluginWorkspaceLayoutState) => Selection,
): Selection;
export function useWorkspaceLayout<Selection>(
  workspaceId: string,
  selector?: (state: PluginWorkspaceLayoutState) => Selection,
): PluginWorkspaceLayout | Selection {
  const source = usePluginWorkspaceLayoutSource();
  if (!source) throw new Error("useWorkspaceLayout must run inside a plugin host");
  const layout = source.layout(workspaceId);
  const read: () => PluginWorkspaceLayout | PluginWorkspaceLayoutState = selector
    ? layout.get
    : () => layout;
  return useSyncExternalStoreWithSelector(
    selector ? layout.subscribe : subscribeNever,
    read,
    read,
    (value) => (selector ? selector(value as PluginWorkspaceLayoutState) : layout),
    shallowEqual,
  );
}
