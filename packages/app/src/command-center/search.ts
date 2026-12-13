import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  createArchivedAgentSource,
  type ArchivedAgent,
  type ArchivedAgentScope,
  type WorkspaceRef,
} from "@/archived-agents";
import {
  createArchivedWorkspaceSource,
  type ArchiveScope,
  type ArchivedWorkspaceHit,
  type ArchivedWorkspaceSource,
} from "@/archived-workspaces";
import { createSearchSession, type SearchSession, type SearchSnapshot } from "@/search";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import type { CommandCenterInteraction } from "./interaction";
import { availableCommandCenterTabs, resolveCommandCenterTab, type CommandCenterTab } from "./tabs";

export type ArchiveHit = ArchivedWorkspaceHit | ArchivedAgent;
type CommandCenterSearchScope = ArchiveScope & ArchivedAgentScope;

export interface CommandCenterArchiveSearch {
  /** The view lists archived results. Otherwise the rest is stale and not shown. */
  asked: boolean;
  snapshot: SearchSnapshot<ArchiveHit>;
  /** A host held more archived workspaces than it sent. */
  cut: boolean;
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
}

const IDLE: CommandCenterArchiveSearch = {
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
  cut: false,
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
    return { includeBackground: typed || context.showBackground, agentsOf: context.workspace };
  }
  if ((view.tab === "all" || view.tab === "workspaces") && typed) {
    return { includeBackground: true, agentsOf: null };
  }
  return null;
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
  let workspaces: ArchivedWorkspaceSource | null = null;
  let context: OpenContext = { workspace: null, showBackground: false };
  let asked = false;
  let lastAsk: { query: string; scope: string } | null = null;

  function refresh() {
    if (!session) return;
    const snapshot = session.getSnapshot();
    const cut = workspaces?.cut ?? false;
    if (asked === state.asked && snapshot === state.snapshot && cut === state.cut) return;
    state = { asked, snapshot, cut };
    for (const listener of listeners) listener();
  }

  /** Asks for what the view lists, in the same tick as the input that changed it. */
  function show(view: View) {
    if (!session) return;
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
      workspaces = createArchivedWorkspaceSource();
      session = createSearchSession<CommandCenterSearchScope, ArchiveHit>({
        sources: [createArchivedAgentSource(), workspaces],
      });
      session.subscribe(refresh);
      show(view);
    },
    show,
    loadMore() {
      if (asked) session?.loadMore();
    },
    close() {
      session?.close();
      session = null;
      workspaces = null;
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
  workspace: WorkspaceRef | null;
  showBackground: boolean;
}): { search: CommandCenterArchiveSearch; loadMore(): void } {
  const [model] = useState(createCommandCenterSearch);
  const context = useRef<OpenContext>({ workspace: null, showBackground: false });
  const { open, interaction, workspace, showBackground } = input;
  useLayoutEffect(() => {
    context.current = { workspace, showBackground };
  }, [showBackground, workspace]);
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
  }, [interaction, model, open]);
  const search = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  return { search, loadMore: model.loadMore };
}
