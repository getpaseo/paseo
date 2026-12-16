import type { NavigationContainerRefWithCurrent } from "expo-router/react-navigation";
import {
  collectAllTabs,
  findPaneById,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import {
  buildPromptLinkKey,
  promptLinkStore,
  selectShownPrompt,
  type PromptLinkStore,
} from "@/navigation/prompt-link-store";
import {
  buildWorkspaceTabParams,
  formatWorkspacePromptParam,
  formatWorkspaceTabIntent,
  parseWorkspacePromptParam,
  readWorkspaceTabIntent,
  WORKSPACE_PROMPT_PARAM,
} from "@/navigation/workspace-tab-params";
import { decodeWorkspaceIdFromPathSegment, parseWorkspaceOpenIntent } from "@/utils/host-routes";
import { prepareWorkspaceTab } from "@/utils/prepare-workspace-tab";
import { buildWorkspaceTabPersistenceKey, type WorkspaceTabTarget } from "@/workspace-tabs/model";

const HOST_WORKSPACE_ROUTE_NAME = "workspace/[workspaceId]/index";

type RootNavigationRef = NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>;
type WorkspaceLayoutStoreApi = Pick<typeof useWorkspaceLayoutStore, "getState" | "subscribe">;
type WorkspaceLayoutState = ReturnType<WorkspaceLayoutStoreApi["getState"]>;

interface WorkspaceRoute {
  key: string;
  name: string;
  params?: Partial<Record<string, unknown>>;
}

/**
 * The tab a workspace URL names: an open still waiting for hydration, else the focused pane's tab.
 * Returns null when the workspace has no focused tab, and undefined before it has a layout.
 */
export function selectWorkspaceUrlTab(
  state: Pick<WorkspaceLayoutState, "layoutByWorkspace" | "pendingOpenByWorkspace">,
  workspaceKey: string,
): WorkspaceTabTarget | null | undefined {
  const pending = state.pendingOpenByWorkspace[workspaceKey];
  if (pending) {
    return pending.target;
  }
  const layout = state.layoutByWorkspace[workspaceKey];
  if (!layout) {
    return undefined;
  }
  const pane = findPaneById(layout.root, layout.focusedPaneId);
  if (!pane?.focusedTabId) {
    return null;
  }
  return collectAllTabs(layout.root).find((tab) => tab.tabId === pane.focusedTabId)?.target ?? null;
}

function readWorkspaceRoute(ref: RootNavigationRef) {
  // Typed routes narrow the container's route to `never`; this only reads key, name and params.
  const route = ref.current?.getCurrentRoute() as WorkspaceRoute | undefined;
  if (route?.name !== HOST_WORKSPACE_ROUTE_NAME) {
    return null;
  }
  const params = route.params ?? {};
  if (typeof params.serverId !== "string") {
    return null;
  }
  const serverId = params.serverId;
  const workspaceId =
    typeof params.workspaceId === "string"
      ? decodeWorkspaceIdFromPathSegment(params.workspaceId)
      : null;
  const workspaceKey = workspaceId
    ? buildWorkspaceTabPersistenceKey({ serverId, workspaceId })
    : null;
  if (!workspaceId || !workspaceKey) {
    return null;
  }
  const prompt = params[WORKSPACE_PROMPT_PARAM];
  return {
    key: route.key,
    serverId,
    workspaceId,
    workspaceKey,
    hasLegacyOpen: Boolean(params.open),
    intent: readWorkspaceTabIntent(params),
    prompt: typeof prompt === "string" && prompt.trim() ? prompt.trim() : null,
  };
}

function parseLinkedTab(intent: string): WorkspaceTabTarget | null {
  const linked = parseWorkspaceOpenIntent(intent);
  return linked?.kind === "agent" || linked?.kind === "terminal" || linked?.kind === "file"
    ? linked
    : null;
}

type WorkspaceRouteSnapshot = NonNullable<ReturnType<typeof readWorkspaceRoute>>;

/** The tab intent and prompt param of a workspace route. */
interface WorkspaceUrlParams {
  intent: string | null;
  prompt: string | null;
}

/** The params a workspace URL should carry, or undefined before the workspace has a layout. */
function selectShownParams(
  state: WorkspaceLayoutState,
  prompts: PromptLinkStore,
  route: WorkspaceRouteSnapshot,
): WorkspaceUrlParams | undefined {
  const target = selectWorkspaceUrlTab(state, route.workspaceKey);
  if (target === undefined) {
    return undefined;
  }
  const prompt =
    target?.kind === "agent"
      ? formatWorkspacePromptParam(
          selectShownPrompt(prompts, buildPromptLinkKey(route.serverId, target.agentId)),
        )
      : undefined;
  return { intent: target ? formatWorkspaceTabIntent(target) : null, prompt: prompt ?? null };
}

/** The tab and agent prompt a route names that differ from what the sync last wrote there. */
function readRouteLinks(route: WorkspaceRouteSnapshot, known: WorkspaceUrlParams | null) {
  const routeTab = route.intent ? parseLinkedTab(route.intent) : null;
  const tab = route.intent !== known?.intent ? routeTab : null;
  const seq =
    routeTab?.kind === "agent" && (tab || route.prompt !== known?.prompt)
      ? parseWorkspacePromptParam(route.prompt)
      : null;
  return {
    tab,
    prompt: routeTab?.kind === "agent" && seq !== null ? { agentId: routeTab.agentId, seq } : null,
  };
}

/** Opens the tab a link names. Returns false when it is already shown and needs no open. */
function openLinkedTab(
  route: WorkspaceRouteSnapshot,
  target: WorkspaceTabTarget,
  shownIntent: string | null,
  openTab: WorkspaceLayoutState["deferOpenTab"],
): boolean {
  // Agents open even when focused: the open pins them, like an `?open=agent:` link, and lets the
  // workspace screen recover an archived workspace.
  if (target.kind !== "agent" && route.intent === shownIntent) {
    return false;
  }
  prepareWorkspaceTab(
    {
      serverId: route.serverId,
      workspaceId: route.workspaceId,
      target,
      pin: target.kind === "agent",
      asTab: true,
    },
    { openTab },
  );
  return true;
}

/** Runs a task once, after the current one. Returns a cancel function. */
export type ScheduleTask = (task: () => void) => () => void;

const scheduleNextTask: ScheduleTask = (task) => {
  const timer = setTimeout(task, 0);
  return () => clearTimeout(timer);
};

export interface WorkspaceTabUrlSyncDeps {
  store?: WorkspaceLayoutStoreApi;
  prompts?: PromptLinkStore;
  scheduleTask?: ScheduleTask;
}

/**
 * Keeps the workspace route's `?agent=` / `?terminal=` / `?file=` param naming the focused tab, and
 * `&prompt=` naming the prompt read in an agent tab, so the address bar can be copied, bookmarked
 * and reloaded. Params the sync did not write (a pasted link, a reload, or Back to an entry) open
 * the tab and jump to the prompt they name. The router owns the params, so its history entries
 * match the address bar and Back restores them without remounting the workspace.
 */
export function startWorkspaceTabUrlSync(
  ref: RootNavigationRef,
  {
    store = useWorkspaceLayoutStore,
    prompts = promptLinkStore,
    scheduleTask = scheduleNextTask,
  }: WorkspaceTabUrlSyncDeps = {},
): () => void {
  // The workspace route entry on screen at the last sync, and the tab intent and prompt its
  // params carry because the sync wrote or handled them. Any other value came from outside.
  // Leaving the route forgets it, so a route that comes back (Back from History) is read as a
  // link again.
  let current: (WorkspaceUrlParams & { key: string; workspaceKey: string }) | null = null;

  const sync = () => {
    const navigation = ref.current;
    const route = readWorkspaceRoute(ref);
    if (!navigation || !route) {
      current = null;
      return;
    }
    const known = current?.key === route.key ? current : null;
    current = {
      key: route.key,
      workspaceKey: route.workspaceKey,
      intent: route.intent,
      prompt: route.prompt,
    };
    if (route.hasLegacyOpen) {
      // The workspace route opens a legacy `?open=` target; tab params beside it are not links.
      return;
    }
    const state = store.getState();
    const shown = selectShownParams(state, prompts, route);
    const links = readRouteLinks(route, known);
    if (links.prompt) {
      // The agent's chat takes the request and jumps once its timeline has loaded.
      prompts.request(buildPromptLinkKey(route.serverId, links.prompt.agentId), links.prompt.seq);
    }
    const opened =
      links.tab !== null &&
      openLinkedTab(route, links.tab, shown?.intent ?? null, state.deferOpenTab);
    if (opened || links.prompt || !shown) {
      return;
    }
    current.intent = shown.intent;
    current.prompt = shown.prompt;
    if (shown.intent !== route.intent || shown.prompt !== route.prompt) {
      // CommonActions.setParams, addressed to this route.
      navigation.dispatch({
        type: "SET_PARAMS",
        payload: {
          params: {
            ...buildWorkspaceTabParams(shown.intent),
            [WORKSPACE_PROMPT_PARAM]: shown.prompt ?? undefined,
          },
        },
        source: route.key,
      });
    }
  };

  let cancelScheduled: (() => void) | null = null;
  // Store and navigation listeners can fire mid-render; dispatch from a fresh task.
  const schedule = () => {
    if (cancelScheduled) {
      return;
    }
    cancelScheduled = scheduleTask(() => {
      cancelScheduled = null;
      sync();
    });
  };

  const unsubscribeStore = store.subscribe((state, previous) => {
    const workspaceKey = current?.workspaceKey;
    if (
      workspaceKey &&
      (state.layoutByWorkspace[workspaceKey] !== previous.layoutByWorkspace[workspaceKey] ||
        state.pendingOpenByWorkspace[workspaceKey] !==
          previous.pendingOpenByWorkspace[workspaceKey])
    ) {
      schedule();
    }
  });
  const unsubscribePrompts = prompts.subscribe(() => {
    if (current) {
      schedule();
    }
  });
  const unsubscribeReady = ref.addListener("ready", schedule);
  const unsubscribeState = ref.addListener("state", schedule);
  schedule();

  return () => {
    unsubscribeStore();
    unsubscribePrompts();
    unsubscribeReady();
    unsubscribeState();
    cancelScheduled?.();
  };
}
