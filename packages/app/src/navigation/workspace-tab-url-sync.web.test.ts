import { afterEach, describe, expect, it } from "vitest";
import type { NavigationContainerRefWithCurrent } from "expo-router/react-navigation";
import type { StateStorage } from "zustand/middleware";
import { buildPromptLinkKey, createPromptLinkStore } from "@/navigation/prompt-link-store";
import { createWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  type ScheduleTask,
  selectWorkspaceUrlTab,
  startWorkspaceTabUrlSync,
} from "./workspace-tab-url-sync.web";

const SERVER_ID = "server-1";
const WORKSPACE_ID = "workspace-a";
const WORKSPACE_KEY = `${SERVER_ID}:${WORKSPACE_ID}`;
const FIRST: WorkspaceTabTarget = { kind: "agent", agentId: "agent-1" };
const SECOND: WorkspaceTabTarget = { kind: "agent", agentId: "agent-2" };

function createMemoryStorage(): StateStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

function createStore() {
  return createWorkspaceLayoutStore(undefined, createMemoryStorage());
}

interface FakeRoute {
  key: string;
  name: string;
  params: Record<string, unknown>;
}

/** A navigation container whose focused route takes `setParams` the way React Navigation does. */
function createFakeNavigation(initialRoute: FakeRoute) {
  let route = initialRoute;
  const listeners = new Map<string, Set<() => void>>();
  const emit = (event: string) => {
    for (const listener of listeners.get(event) ?? []) listener();
  };
  const ref = {
    current: {
      getCurrentRoute: () => route,
      dispatch: (action: { type: string; payload: { params: object }; source?: string }) => {
        expect(action).toMatchObject({ type: "SET_PARAMS", source: route.key });
        route = { ...route, params: { ...route.params, ...action.payload.params } };
        emit("state");
      },
    },
    addListener: (event: string, listener: () => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return () => set.delete(listener);
    },
  };
  return {
    ref: ref as unknown as NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>,
    params: () => route.params,
    /** Back/Forward resets the route to a history entry's recorded params. */
    restore: (next: FakeRoute) => {
      route = next;
      emit("state");
    },
  };
}

function workspaceRoute(params: Record<string, unknown> = {}, key = "route-1"): FakeRoute {
  return {
    key,
    name: "workspace/[workspaceId]/index",
    params: { serverId: SERVER_ID, workspaceId: WORKSPACE_ID, ...params },
  };
}

function openTab(store: ReturnType<typeof createStore>, target: WorkspaceTabTarget): string {
  const tabId = store.getState().openTab({ workspaceKey: WORKSPACE_KEY, target, intent: "reveal" });
  expect(tabId).not.toBeNull();
  return tabId!;
}

/** A scheduler that runs queued tasks only when the test flushes it. */
function createTaskQueue() {
  let tasks: Array<() => void> = [];
  const scheduleTask: ScheduleTask = (task) => {
    tasks.push(task);
    return () => {
      tasks = tasks.filter((queued) => queued !== task);
    };
  };
  return {
    scheduleTask,
    flush: () => {
      while (tasks.length > 0) {
        const [task, ...rest] = tasks;
        tasks = rest;
        task?.();
      }
    },
  };
}

/** What the workspace screen does once it has hydrated: opens the pending tab. */
function consumePendingOpen(store: ReturnType<typeof createStore>) {
  store.getState().consumePendingOpen(WORKSPACE_KEY);
}

function pendingOpen(store: ReturnType<typeof createStore>) {
  return store.getState().pendingOpenByWorkspace[WORKSPACE_KEY];
}

describe("selectWorkspaceUrlTab", () => {
  it("has no answer before the workspace has a layout", () => {
    expect(selectWorkspaceUrlTab(createStore().getState(), WORKSPACE_KEY)).toBeUndefined();
  });

  it("names an open that is still waiting for hydration", () => {
    const store = createStore();
    store.getState().deferOpenTab({ workspaceKey: WORKSPACE_KEY, target: FIRST, intent: "reveal" });

    expect(selectWorkspaceUrlTab(store.getState(), WORKSPACE_KEY)).toEqual(FIRST);
  });

  it("follows the focused tab of the focused pane", () => {
    const store = createStore();
    const firstTabId = openTab(store, FIRST);
    openTab(store, { kind: "terminal", terminalId: "term-1" });
    expect(selectWorkspaceUrlTab(store.getState(), WORKSPACE_KEY)).toEqual({
      kind: "terminal",
      terminalId: "term-1",
    });

    store.getState().focusTab(WORKSPACE_KEY, firstTabId);

    expect(selectWorkspaceUrlTab(store.getState(), WORKSPACE_KEY)).toEqual(FIRST);
  });
});

describe("startWorkspaceTabUrlSync", () => {
  let stop: (() => void) | null = null;

  afterEach(() => {
    stop?.();
    stop = null;
  });

  function start(store: ReturnType<typeof createStore>, route: FakeRoute) {
    const navigation = createFakeNavigation(route);
    const queue = createTaskQueue();
    const prompts = createPromptLinkStore();
    stop = startWorkspaceTabUrlSync(navigation.ref, {
      store,
      prompts,
      scheduleTask: queue.scheduleTask,
    });
    queue.flush();
    return { navigation, flush: queue.flush, prompts };
  }

  it("names the focused tab in the route params and follows focus", () => {
    const store = createStore();
    const firstTabId = openTab(store, FIRST);
    openTab(store, { kind: "terminal", terminalId: "term-1" });
    const { navigation, flush } = start(store, workspaceRoute());
    expect(navigation.params()).toMatchObject({ agent: undefined, terminal: "term-1" });

    store.getState().focusTab(WORKSPACE_KEY, firstTabId);
    flush();

    expect(navigation.params()).toMatchObject({ agent: "agent-1", terminal: undefined });
  });

  it("clears the params when the focused tab has no link", () => {
    const store = createStore();
    openTab(store, FIRST);
    const { navigation, flush } = start(store, workspaceRoute());
    expect(navigation.params()).toMatchObject({ agent: "agent-1" });

    openTab(store, { kind: "draft", draftId: "draft-1" });
    flush();

    expect(navigation.params()).toMatchObject({ agent: undefined, terminal: undefined });
  });

  it("opens the tab a link names, as a pinned tab, instead of overwriting it", () => {
    const store = createStore();
    openTab(store, FIRST);
    const { navigation } = start(store, workspaceRoute({ agent: "agent-2" }));

    expect(pendingOpen(store)).toMatchObject({ target: SECOND, pin: true, asTab: true });
    expect(navigation.params()).toMatchObject({ agent: "agent-2" });
  });

  it("pins a linked agent that is already focused", () => {
    const store = createStore();
    openTab(store, FIRST);
    start(store, workspaceRoute({ agent: "agent-1" }));

    expect(pendingOpen(store)).toMatchObject({ target: FIRST, pin: true });
  });

  it("opens a linked file as a tab, not a compact sheet", () => {
    const store = createStore();
    store.getState().setLayoutMode("compact");
    openTab(store, FIRST);
    const { navigation, flush } = start(store, workspaceRoute({ file: "c3JjL2EudHM" }));
    expect(pendingOpen(store)?.target).toEqual({ kind: "file", path: "src/a.ts" });

    consumePendingOpen(store);
    flush();

    expect(selectWorkspaceUrlTab(store.getState(), WORKSPACE_KEY)).toEqual({
      kind: "file",
      path: "src/a.ts",
    });
    expect(navigation.params()).toMatchObject({ file: "c3JjL2EudHM" });
  });

  it("does not reopen a tab after the user leaves it", () => {
    const store = createStore();
    openTab(store, { kind: "terminal", terminalId: "term-1" });
    const { navigation, flush } = start(store, workspaceRoute({ agent: "agent-1" }));
    consumePendingOpen(store);
    flush();
    expect(navigation.params()).toMatchObject({ agent: "agent-1" });

    openTab(store, SECOND);
    flush();

    expect(navigation.params()).toMatchObject({ agent: "agent-2" });
    expect(pendingOpen(store)).toBeUndefined();
  });

  it("restores the tab an older history entry named", () => {
    const store = createStore();
    openTab(store, FIRST);
    const { navigation, flush } = start(store, workspaceRoute());
    openTab(store, SECOND);
    flush();
    expect(navigation.params()).toMatchObject({ agent: "agent-2" });

    navigation.restore(workspaceRoute({ agent: "agent-1" }, "route-0"));
    flush();

    expect(pendingOpen(store)?.target).toEqual(FIRST);
  });

  it("restores the tab a route named when Back returns to it after focus changed", () => {
    const store = createStore();
    const firstTabId = openTab(store, FIRST);
    openTab(store, SECOND);
    store.getState().focusTab(WORKSPACE_KEY, firstTabId);
    const { navigation, flush } = start(store, workspaceRoute());
    expect(navigation.params()).toMatchObject({ agent: "agent-1" });
    const entry = workspaceRoute(navigation.params());

    navigation.restore({ key: "sessions-1", name: "sessions", params: {} });
    flush();
    openTab(store, SECOND);
    flush();
    navigation.restore(entry);
    flush();

    expect(pendingOpen(store)?.target).toEqual(FIRST);
    expect(navigation.params()).toMatchObject({ agent: "agent-1" });
  });

  it("lets a legacy open intent win over tab params beside it", () => {
    const store = createStore();
    openTab(store, FIRST);
    const { navigation, flush } = start(
      store,
      workspaceRoute({ open: "agent:agent-2", agent: "agent-1" }),
    );
    expect(pendingOpen(store)).toBeUndefined();

    // The workspace route opens the legacy target and clears `open`.
    store
      .getState()
      .deferOpenTab({ workspaceKey: WORKSPACE_KEY, target: SECOND, intent: "reveal" });
    navigation.restore(workspaceRoute({ open: undefined, agent: "agent-1" }));
    flush();

    expect(pendingOpen(store)?.target).toEqual(SECOND);
    expect(navigation.params()).toMatchObject({ agent: "agent-2" });
  });

  it("ignores routes other than a workspace", () => {
    const store = createStore();
    openTab(store, FIRST);
    const { navigation } = start(store, { key: "settings-1", name: "settings", params: {} });

    expect(navigation.params()).toEqual({});
  });

  describe("prompt links", () => {
    const FIRST_PROMPTS = buildPromptLinkKey(SERVER_ID, "agent-1");

    it("names the prompt the focused agent's chat shows, and only for agent tabs", () => {
      const store = createStore();
      openTab(store, FIRST);
      const { navigation, flush, prompts } = start(store, workspaceRoute());
      expect(navigation.params()).toMatchObject({ agent: "agent-1", prompt: undefined });

      prompts.setShown(FIRST_PROMPTS, 12);
      flush();
      expect(navigation.params()).toMatchObject({ agent: "agent-1", prompt: "12" });

      prompts.setShown(FIRST_PROMPTS, null);
      flush();
      expect(navigation.params()).toMatchObject({ agent: "agent-1", prompt: undefined });

      prompts.setShown(FIRST_PROMPTS, 12);
      openTab(store, { kind: "terminal", terminalId: "term-1" });
      flush();
      expect(navigation.params()).toMatchObject({ terminal: "term-1", prompt: undefined });
    });

    it("asks the chat to jump to the prompt a link names, keeping the param", () => {
      const store = createStore();
      openTab(store, FIRST);
      const { navigation, prompts } = start(
        store,
        workspaceRoute({ agent: "agent-1", prompt: "12" }),
      );

      expect(prompts.getRequest(FIRST_PROMPTS)).toBe(12);
      expect(navigation.params()).toMatchObject({ agent: "agent-1", prompt: "12" });
    });

    it("follows the chat once it has taken the link's prompt", () => {
      const store = createStore();
      openTab(store, FIRST);
      const { navigation, flush, prompts } = start(
        store,
        workspaceRoute({ agent: "agent-1", prompt: "12" }),
      );
      consumePendingOpen(store);
      // The chat takes the request, names its target, then the reader scrolls on.
      expect(prompts.takeRequest(FIRST_PROMPTS)).toBe(12);
      prompts.setShown(FIRST_PROMPTS, 12);
      flush();
      expect(navigation.params()).toMatchObject({ prompt: "12" });

      prompts.setShown(FIRST_PROMPTS, 9);
      flush();

      expect(navigation.params()).toMatchObject({ prompt: "9" });
      expect(prompts.getRequest(FIRST_PROMPTS)).toBeUndefined();
    });

    it("asks for the prompt an older history entry names", () => {
      const store = createStore();
      openTab(store, FIRST);
      const { navigation, flush, prompts } = start(store, workspaceRoute());
      prompts.setShown(FIRST_PROMPTS, 20);
      flush();
      expect(navigation.params()).toMatchObject({ prompt: "20" });

      navigation.restore(workspaceRoute({ agent: "agent-1", prompt: "4" }, "route-0"));
      flush();

      expect(prompts.getRequest(FIRST_PROMPTS)).toBe(4);
      expect(navigation.params()).toMatchObject({ prompt: "4" });
    });

    it("drops a prompt beside a tab that is not an agent", () => {
      const store = createStore();
      openTab(store, { kind: "terminal", terminalId: "term-1" });
      const { navigation, prompts } = start(
        store,
        workspaceRoute({ terminal: "term-1", prompt: "4" }),
      );

      expect(navigation.params()).toMatchObject({ terminal: "term-1", prompt: undefined });
      expect(prompts.getRequest(FIRST_PROMPTS)).toBeUndefined();
    });

    it("drops a prompt param that names no position", () => {
      const store = createStore();
      openTab(store, FIRST);
      const { navigation, flush, prompts } = start(
        store,
        workspaceRoute({ agent: "agent-1", prompt: "latest" }),
      );
      consumePendingOpen(store);
      flush();

      expect(navigation.params()).toMatchObject({ agent: "agent-1", prompt: undefined });
      expect(prompts.getRequest(FIRST_PROMPTS)).toBeUndefined();
    });
  });
});
