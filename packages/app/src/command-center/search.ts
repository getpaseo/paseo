import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  createArchivedAgentSource,
  type ArchivedAgent,
  type ArchivedAgentScope,
  type WorkspaceRef,
} from "@/archived-agents";
import {
  createArchivedWorkspaceSource,
  holdLatestArchivedWorkspaces,
  type ArchiveScope,
  type ArchivedWorkspace,
  type ArchivedWorkspaceHit,
  type HeldArchivedWorkspaces,
} from "@/archived-workspaces";
import { createSearchSession, type SearchSession, type SearchSnapshot } from "@/search";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import type { CommandCenterInteraction } from "./interaction";
import { availableCommandCenterTabs, resolveCommandCenterTab, type CommandCenterTab } from "./tabs";

export type ArchiveHit = ArchivedWorkspaceHit | ArchivedAgent;
type CommandCenterSearchScope = ArchiveScope & ArchivedAgentScope;

export interface CommandCenterArchiveSearch {
  serverId?: string;
  /** The view lists archived results. Otherwise the rest is stale and not shown. */
  asked: boolean;
  snapshot: SearchSnapshot<ArchiveHit>;
  /**
   * The latest archived workspaces All and Workspaces end with before anything is typed. Taken
   * when the user opens Command Center, switches tab or clears the field, and held until then.
   */
  preview: readonly ArchivedWorkspace[];
}

interface View {
  tab: CommandCenterTab;
  inSublist: boolean;
  query: string;
}

/** Read when Command Center opens. Neither changes while it is open. */
interface OpenContext {
  workspace: WorkspaceRef | null;
  showBackground: boolean;
  serverId?: string;
}

/** What the list end pages. Without archived agents, it pages only archived workspaces. */
export interface LoadMore {
  archivedAgents: boolean;
}

const NO_PREVIEW: readonly ArchivedWorkspace[] = [];

const IDLE: CommandCenterArchiveSearch = {
  preview: NO_PREVIEW,
  asked: false,
  snapshot: {
    query: "",
    rows: [],
    pending: false,
    landed: false,
    hasMore: false,
    loadingMore: false,
    errors: [],
  },
};

/**
 * All and Workspaces search the archive once something is typed. Archived lists it, and the open
 * workspace's archived agents, with or without a query. Actions and sub-lists never ask.
 */
function scopeFor(view: View, context: OpenContext): CommandCenterSearchScope | null {
  if (view.inSublist) return null;
  const typed = view.query.trim() !== "";
  if (view.tab === "archived") {
    // Someone searching for a workspace wants it whether or not it ran in the background.
    const { serverId, workspace } = context;
    return {
      includeBackground: typed || context.showBackground,
      agentsOf: !serverId || workspace?.serverId === serverId ? workspace : null,
      serverId,
    };
  }
  if ((view.tab === "all" || view.tab === "workspaces") && typed) {
    return { includeBackground: true, agentsOf: null, serverId: context.serverId };
  }
  return null;
}

/** The view that ends with the archived preview, or null when it shows none. */
function previewOf(view: View): CommandCenterTab | null {
  if (view.inSublist || view.query.trim() !== "") return null;
  return view.tab === "all" || view.tab === "workspaces" ? view.tab : null;
}

function scopeKey(scope: CommandCenterSearchScope): string {
  const workspace = scope.agentsOf;
  return `${scope.includeBackground}:${workspace ? `${workspace.serverId}:${workspace.workspaceId}` : ""}`;
}

/** The archive search behind one Command Center open. */
function createCommandCenterSearch() {
  const listeners = new Set<() => void>();
  let state = IDLE;
  let session: SearchSession<CommandCenterSearchScope, ArchiveHit> | null = null;
  let context: OpenContext = { workspace: null, showBackground: false };
  let asked = false;
  let lastAsk: { query: string; scope: string } | null = null;
  let held: HeldArchivedWorkspaces | null = null;
  let heldFor: CommandCenterTab | null = null;
  let workspaceSourceId: string | null = null;

  function refresh() {
    if (!session) return;
    const snapshot = session.getSnapshot();
    const preview = held?.get() ?? NO_PREVIEW;
    if (
      asked === state.asked &&
      snapshot === state.snapshot &&
      preview === state.preview &&
      context.serverId === state.serverId
    )
      return;
    state = { asked, snapshot, preview, serverId: context.serverId };
    for (const listener of listeners) listener();
  }

  /** Takes the preview again when the user arrives at a view that ends with it. */
  function holdPreview(view: View) {
    const next = previewOf(view);
    if (next === heldFor) return;
    heldFor = next;
    held?.release();
    held = next
      ? holdLatestArchivedWorkspaces({
          includeBackground: context.showBackground,
          serverId: context.serverId,
          onChange: refresh,
        })
      : null;
  }

  /** Asks for what the view lists, in the same tick as the input that changed it. */
  function show(view: View) {
    if (!session) return;
    holdPreview(view);
    const scope = scopeFor(view, context);
    if (!scope) {
      asked = false;
      lastAsk = null;
      refresh();
      return;
    }
    const ask = { query: view.query, scope: scopeKey(scope) };
    if (lastAsk?.query === ask.query && lastAsk.scope === ask.scope) return;
    lastAsk = ask;
    asked = true;
    session.ask(view.query, scope);
    refresh();
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open(openContext: OpenContext, view: View) {
      context = openContext;
      const workspaceSource = createArchivedWorkspaceSource();
      workspaceSourceId = workspaceSource.id;
      session = createSearchSession<CommandCenterSearchScope, ArchiveHit>({
        sources: [createArchivedAgentSource(), workspaceSource],
      });
      session.subscribe(refresh);
      show(view);
    },
    show,
    loadMore(input: LoadMore) {
      if (!asked || !session || !workspaceSourceId) return;
      session.loadMore(input.archivedAgents ? undefined : [workspaceSourceId]);
    },
    close() {
      session?.close();
      session = null;
      held?.release();
      held = null;
      heldFor = null;
      asked = false;
      lastAsk = null;
      state = IDLE;
      for (const listener of listeners) listener();
    },
  };
}

function readView(interaction: CommandCenterInteraction): View {
  const store = useKeyboardShortcutsStore.getState();
  return {
    tab: resolveCommandCenterTab(store.commandCenterTab, availableCommandCenterTabs()),
    inSublist: store.commandCenterSublist !== null,
    query: interaction.getSnapshot().query,
  };
}

/**
 * The archive search while Command Center is open. It asks from the query and tab stores'
 * own notifications, so a keystroke's archived matches land in the render the keystroke causes.
 */
export function useCommandCenterArchiveSearch(input: {
  open: boolean;
  interaction: CommandCenterInteraction;
  serverId?: string;
  workspace: WorkspaceRef | null;
  showBackground: boolean;
}): { search: CommandCenterArchiveSearch; loadMore(input: LoadMore): void } {
  const [model] = useState(createCommandCenterSearch);
  const context = useRef<OpenContext>({ workspace: null, showBackground: false });
  const { open, interaction, workspace, showBackground, serverId } = input;
  useLayoutEffect(() => {
    context.current = { workspace, showBackground, serverId };
  }, [showBackground, workspace, serverId]);
  useLayoutEffect(() => {
    if (!open) return;
    model.open(context.current, readView(interaction));
    const show = () => model.show(readView(interaction));
    const stopQuery = interaction.subscribe(show);
    const stopTab = useKeyboardShortcutsStore.subscribe(show);
    return () => {
      stopQuery();
      stopTab();
      model.close();
    };
  }, [interaction, model, open, serverId]);
  const search = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  return { search, loadMore: model.loadMore };
}
