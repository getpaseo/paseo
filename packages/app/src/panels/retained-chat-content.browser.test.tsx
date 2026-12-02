import React, {
  act,
  Profiler,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { useAgentStreamTail } from "@/agent-stream/use-agent-stream-tail";
import { useSessionStore } from "@/stores/session-store";
import type { StreamItem } from "@/types/stream";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { PortalProvider } from "@gorhom/portal";
import { RetainedPanelActivity, useRetainedPanelActive } from "@/components/retained-panel";
import {
  FloatingPanelPortalHost,
  FloatingPanelPortalHostNameProvider,
} from "@/components/ui/floating-panel-portal";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  useHoverCardOpen,
} from "@/components/ui/hover-card";
import { RetainedChatContent as NativeChat } from "./retained-chat-content.native";
import { RetainedChatContent as WebChat } from "./retained-chat-content.web";
import { useMountedTabSet } from "@/screens/workspace/use-mounted-tab-set";

import {
  ComposerEditingScope,
  ComposerEditingSessionsProvider,
  WorkspaceComposerEditingSessionsProvider,
  useComposerEditingSession,
} from "@/composer/editing-session";
import {
  DiffDocumentWorkspaceCacheProvider,
  useDiffDocumentWorkspaceCache,
} from "@/git/diff-document/workspace-cache";
import {
  AssistantFileLinkResolverProvider,
  useAssistantFileLinkEnvironment,
} from "@/assistant-file-links";
import type { ContextBridge } from "@/components/ui/isolated-bottom-sheet-modal";

import { render as renderEnvironment } from "@testing-library/react";
import {
  SheetPaneHostProvider,
  useSheetPaneBridge,
  type SheetPaneHost,
} from "@/screens/workspace/sheet-pane";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useAssistantFileLinkActions, type InlinePathTarget } from "@/assistant-file-links";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const SHEET_PANE_HOST: SheetPaneHost = {
  workspaceKey: "host:workspace",
  serverId: "host",
  workspaceId: "workspace",
  isWorkspaceFocused: true,
  buildContent: () => {
    throw new Error("The environment probe builds no pane content");
  },
};
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

for (const [runtime, Chat] of [
  ["native", NativeChat],
  ["web", WebChat],
] as const) {
  it(`${runtime} retains local state while applying its hidden rendering policy`, async () => {
    let version = 0,
      commits = 0,
      mounts = 0;
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
    function Content() {
      const value = useSyncExternalStore(subscribe, () => version);
      const [local] = useState(() => "unsaved-local-draft");
      useLayoutEffect(() => {
        mounts++;
      }, []);
      useLayoutEffect(() => {
        commits++;
      });
      return (
        <span>
          {local}:{value}
        </span>
      );
    }
    const render = (active: boolean) =>
      act(() =>
        root.render(
          <RetainedPanelActivity active={active}>
            <Chat>
              <Content />
            </Chat>
          </RetainedPanelActivity>,
        ),
      );
    render(true);
    render(false);
    const hiddenCommits = commits;
    await act(async () => {
      version++;
      listeners.forEach((listener) => listener());
    });
    expect(commits - hiddenCommits).toBe(runtime === "native" ? 1 : 0);
    render(true);
    expect(container.textContent).toBe("unsaved-local-draft:1");
    // Web Suspense reruns layout effects on reveal; local state survives in both runtimes.
    expect(mounts).toBe(runtime === "native" ? 1 : 2);
  });
}

it("retains modified panels beyond the LRU cap and evicts them normally after save", () => {
  let mounted: string[] = [];
  const allTabIds = ["a", "b", "c", "d", "e"];
  function Host({ active, modified }: { active: string; modified: Set<string> }) {
    const { mountedTabIds } = useMountedTabSet({
      activeTabId: active,
      allTabIds,
      retainedTabIds: modified,
      cap: 3,
    });
    mounted = [...mountedTabIds];
    return null;
  }
  const render = (active: string, modified = new Set<string>()) =>
    act(() => root.render(<Host active={active} modified={modified} />));
  render("a");
  render("b");
  render("c");
  render("d");
  expect(mounted).toEqual(["d", "c", "b"]);
  render("e", new Set(["a", "b", "c", "d"]));
  expect(mounted).toEqual(["e", "a", "b", "c", "d"]);
  render("e");
  expect(mounted).toEqual(["e", "a", "b"]);
});

describe("workspace sheet environment", () => {
  it("shares editing sessions and diff cache across the host, keeping resolver updates live", async () => {
    let bridge: ContextBridge = (children) => children;
    const observations = new Map<string, ReturnType<typeof useEnvironment>>();
    let mounts = 0;
    const queryClient = new QueryClient();
    const opened: Array<{ root: string; path: string }> = [];
    function useEnvironment() {
      return {
        session: useComposerEditingSession("chat"),
        cache: useDiffDocumentWorkspaceCache(),
        files: useAssistantFileLinkEnvironment(),
        active: useRetainedPanelActive(),
        actions: useAssistantFileLinkActions(),
      };
    }
    function Probe({ name }: { name: string }) {
      observations.set(name, useEnvironment());
      useEffect(() => {
        if (name === "sheet") mounts++;
      }, [name]);
      return null;
    }
    function CaptureBridge() {
      bridge = useSheetPaneBridge();
      return (
        <ComposerEditingScope tabId="file" targetKey="file:a">
          <Probe name="pane" />
        </ComposerEditingScope>
      );
    }
    function Capture() {
      return (
        <SheetPaneHostProvider value={SHEET_PANE_HOST}>
          <CaptureBridge />
        </SheetPaneHostProvider>
      );
    }
    function Source({ workspaceRoot, active }: { workspaceRoot: string; active: boolean }) {
      const onOpenFile = useCallback(
        (target: InlinePathTarget) => {
          opened.push({ root: workspaceRoot, path: target.path });
        },
        [workspaceRoot],
      );
      return (
        <QueryClientProvider client={queryClient}>
          <ComposerEditingSessionsProvider>
            <WorkspaceComposerEditingSessionsProvider
              workspaceKey="host:workspace"
              tabIds={["file"]}
            >
              <DiffDocumentWorkspaceCacheProvider>
                <AssistantFileLinkResolverProvider
                  workspaceRoot={workspaceRoot}
                  onOpenWorkspaceFile={onOpenFile}
                >
                  <RetainedPanelActivity active={active}>
                    <Capture />
                  </RetainedPanelActivity>
                </AssistantFileLinkResolverProvider>
              </DiffDocumentWorkspaceCacheProvider>
            </WorkspaceComposerEditingSessionsProvider>
          </ComposerEditingSessionsProvider>
        </QueryClientProvider>
      );
    }
    const source = renderEnvironment(<Source workspaceRoot="/before" active />);
    const sheetContent = (
      <ComposerEditingScope tabId="file" targetKey="file:a">
        <Probe name="sheet" />
      </ComposerEditingScope>
    );
    const sheet = renderEnvironment(
      <QueryClientProvider client={queryClient}>{bridge(sheetContent)}</QueryClientProvider>,
    );
    const pane = observations.get("pane")!;
    expect(observations.get("sheet")?.session).toBe(pane.session);
    expect(observations.get("sheet")?.cache).toBe(pane.cache);
    expect(observations.get("sheet")?.files.workspaceRoot).toBe("/before");
    const actions = observations.get("sheet")!.actions;
    act(() => pane.session.setFullscreen(true));
    source.rerender(<Source workspaceRoot="/after" active={false} />);
    // An action captured before the provider update must already use the live resolver value.
    await act(async () => actions.open({ href: "/after/linked.ts" }, "preferred"));
    expect(opened).toEqual([{ root: "/after", path: "/after/linked.ts" }]);
    sheet.rerender(
      <QueryClientProvider client={queryClient}>{bridge(sheetContent)}</QueryClientProvider>,
    );
    expect(observations.get("sheet")?.session).toBe(pane.session);
    expect(observations.get("sheet")?.session.getFullscreen()).toBe(true);
    expect(observations.get("sheet")?.cache).toBe(pane.cache);
    expect(observations.get("sheet")?.files.workspaceRoot).toBe("/after");
    expect(observations.get("sheet")?.active).toBe(false);
    expect(mounts).toBe(1);
    sheet.unmount();
    source.unmount();
  });
});

for (const [runtime, Chat] of [
  ["native", NativeChat],
  ["web", WebChat],
] as const) {
  it(`${runtime} ignores hidden stream chunks and reads the latest transcript on reveal`, async () => {
    const serverId = `hidden-stream-${runtime}`;
    const agentId = "background-agent";
    const store = useSessionStore.getState();
    store.initializeSession(serverId, null);
    const profile = {
      commits: 0,
      onRender() {
        profile.commits++;
      },
    };
    const publish = (text: string) => {
      const item: StreamItem = {
        id: "message",
        kind: "assistant_message",
        text,
        timestamp: new Date(),
      };
      store.setAgentStreamTail(serverId, new Map([[agentId, [item]]]));
    };
    function Content() {
      const items = useAgentStreamTail(serverId, agentId);
      const [draft] = useState("unsent draft");
      return (
        <span>
          {draft}:{items?.[0]?.kind === "assistant_message" ? items[0].text : ""}
        </span>
      );
    }
    const show = (active: boolean) =>
      act(() =>
        root.render(
          <Profiler id="workspace" onRender={profile.onRender}>
            <RetainedPanelActivity active={active}>
              <Chat>
                <Content />
              </Chat>
            </RetainedPanelActivity>
          </Profiler>,
        ),
      );
    try {
      publish("first chunk");
      show(true);
      expect(container.textContent).toBe("unsent draft:first chunk");
      show(false);
      const hiddenCommits = profile.commits;
      for (let index = 0; index < 10; index++) {
        await act(async () => publish(`chunk ${index}`));
      }
      expect(profile.commits).toBe(hiddenCommits);
      show(true);
      expect(container.textContent).toBe("unsent draft:chunk 9");
      await act(async () => publish("live after reveal"));
      expect(container.textContent).toBe("unsent draft:live after reveal");
    } finally {
      act(() => root.render(null));
      store.clearSession(serverId);
    }
  });
}

function observeNextFadeOutClone(host: Element, options?: { pause?: boolean }) {
  let resolveClone!: (info: { animationName: string; animationDuration: string }) => void;
  const promise = new Promise<{ animationName: string; animationDuration: string }>((resolve) => {
    resolveClone = resolve;
  });
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        const dialog = node.matches('[role="dialog"]')
          ? node
          : node.querySelector<HTMLElement>('[role="dialog"]');
        if (dialog?.style.animationName) {
          if (options?.pause) {
            dialog.style.animationPlayState = "paused";
          }
          observer.disconnect();
          resolveClone({
            animationName: dialog.style.animationName,
            animationDuration: dialog.style.animationDuration,
          });
          return;
        }
      }
    }
  });
  observer.observe(host, { childList: true, subtree: true });
  return { promise, disconnect: () => observer.disconnect() };
}

function createFrameSampler<T>(sample: () => T, frameCount = 3) {
  let resolveFrames!: (frames: T[]) => void;
  const promise = new Promise<T[]>((resolve) => {
    resolveFrames = resolve;
  });
  const start = () => {
    const recorded: T[] = [];
    const step = () => {
      recorded.push(sample());
      if (recorded.length < frameCount) {
        requestAnimationFrame(step);
      } else {
        resolveFrames(recorded);
      }
    };
    requestAnimationFrame(step);
  };
  return { start, promise };
}

it("web removes an open hover card portal before passive effects flush and across live host changes", async () => {
  act(() =>
    root.render(
      <HoverCard>
        <HoverCardTrigger focusable accessibilityLabel="Context window">
          <span>trigger</span>
        </HoverCardTrigger>
        <HoverCardContent placement="top" role="dialog" accessibilityLabel="Context window">
          <span>25% used</span>
        </HoverCardContent>
      </HoverCard>,
    ),
  );
  expect(container.querySelector('[role="dialog"]')).toBeNull();

  let deactivate!: () => void;
  let switchHost!: (next: string) => void;
  let onActiveTabCommitted: (() => void) | null = null;
  let onCardClose: (() => void) | null = null;
  let hookOpen = false;

  function TriggerLabel() {
    hookOpen = useHoverCardOpen();
    return <span>trigger</span>;
  }

  function CardBody() {
    useLayoutEffect(
      () => () => {
        const callback = onCardClose;
        onCardClose = null;
        callback?.();
      },
      [],
    );
    return <span>25% used</span>;
  }

  function ActiveTabProbe() {
    useLayoutEffect(() => {
      const notify = onActiveTabCommitted;
      onActiveTabCommitted = null;
      if (notify) queueMicrotask(notify);
    }, []);
    return <span data-testid="active-tab-probe">active tab</span>;
  }

  function Harness() {
    const [active, setActive] = useState(true);
    const [hostName, setHostName] = useState("host-a");
    deactivate = () => setActive(false);
    switchHost = setHostName;
    return (
      <PortalProvider shouldAddRootHost={false}>
        <button type="button">Outside</button>
        <FloatingPanelPortalHostNameProvider hostName={hostName}>
          <RetainedPanelActivity active={active}>
            <WebChat>
              <HoverCard>
                <HoverCardTrigger focusable accessibilityLabel="Context window">
                  <TriggerLabel />
                </HoverCardTrigger>
                <HoverCardContent
                  placement="bottom"
                  role="dialog"
                  accessibilityLabel="Context window"
                >
                  <CardBody />
                </HoverCardContent>
              </HoverCard>
            </WebChat>
          </RetainedPanelActivity>
          {!active ? <ActiveTabProbe /> : null}
        </FloatingPanelPortalHostNameProvider>
        <div data-testid="host-a">
          <FloatingPanelPortalHost name="host-a" />
        </div>
        <div data-testid="host-b">
          <FloatingPanelPortalHost name="host-b" />
        </div>
      </PortalProvider>
    );
  }

  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  act(() => root.render(<Harness />));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    const hostA = container.querySelector('[data-testid="host-a"]')!;
    const hostB = container.querySelector('[data-testid="host-b"]')!;

    await page.getByRole("button", { name: "Context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    expect(hostA.querySelector('[role="dialog"]')).not.toBeNull();

    // Switch portal host while the card is open so key={portalHostName} remounts into host-b
    // without leaving an exiting clone behind in host-a.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    act(() => switchHost("host-b"));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(hostA.querySelector('[role="dialog"]')).toBeNull();
    expect(hostB.querySelector('[role="dialog"]')).not.toBeNull();

    // Dismiss via Escape, reopen while the earlier FadeOut clone is still in host-b, then migrate
    // back to host-a: both the earlier FadeOut clone and the unmounting surface clone must leave host-b.
    const hostBFade = observeNextFadeOutClone(hostB, { pause: true });
    try {
      await userEvent.keyboard("{Escape}");
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      await expect(hostBFade.promise).resolves.toEqual({
        animationName: "FadeOut",
        animationDuration: "0.08s",
      });
    } finally {
      hostBFade.disconnect();
    }
    await page.getByRole("button", { name: "Outside" }).hover();
    await page.getByRole("button", { name: "Context window" }).hover();
    await expect.poll(() => hookOpen).toBe(true);
    expect(hostB.querySelectorAll('[role="dialog"]')).toHaveLength(2);

    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    act(() => switchHost("host-a"));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    expect(hostB.querySelectorAll('[role="dialog"]')).toHaveLength(0);
    expect(Array.from(hostA.querySelectorAll('[role="dialog"]')).map((d) => d.textContent)).toEqual(
      ["25% used"],
    );
    for (let frame = 0; frame < 3; frame++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      expect(hostB.querySelectorAll('[role="dialog"]')).toHaveLength(0);
      expect(
        Array.from(hostA.querySelectorAll('[role="dialog"]')).map((d) => d.textContent),
      ).toEqual(["25% used"]);
    }

    // Closing in host-a and migrating portalHostName to host-b before Reanimated's MutationObserver
    // reattaches the detached clone leaves zero dialogs in host-a, then reopens cleanly in host-b.
    const cascadeHostFrames = createFrameSampler(() => ({
      hostA: Array.from(hostA.querySelectorAll('[role="dialog"]')).map((d) => d.textContent),
      hostB: Array.from(hostB.querySelectorAll('[role="dialog"]')).map((d) => d.textContent),
    }));
    onCardClose = () => {
      switchHost("host-b");
      cascadeHostFrames.start();
    };
    await userEvent.keyboard("{Escape}");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    for (const frame of await cascadeHostFrames.promise) {
      expect(frame.hostA).toEqual([]);
      expect(frame.hostB.length).toBeLessThanOrEqual(1);
    }
    await page.getByRole("button", { name: "Outside" }).hover();
    await page.getByRole("button", { name: "Context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    expect(hostB.querySelector('[role="dialog"]')).not.toBeNull();

    // Sample at the microtask checkpoint right after the non-discrete deactivation commit finishes
    // (after commitRoot + sync PortalHost flush, before React's queued MessageChannel passive flush).
    const snapshot = await new Promise<{ activeTabMounted: boolean; dialogCount: number }>(
      (resolve) => {
        onActiveTabCommitted = () => {
          resolve({
            activeTabMounted: container.querySelector('[data-testid="active-tab-probe"]') !== null,
            dialogCount: container.querySelectorAll('[role="dialog"]').length,
          });
        };
        setTimeout(() => deactivate(), 0);
      },
    );

    expect(snapshot).toEqual({ activeTabMounted: true, dialogCount: 0 });
  } finally {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

it("web keeps a pointer-hovered card open across external focus shifts after re-enabling", async () => {
  let setActiveState!: (next: boolean) => void;
  function FocusHarness() {
    const [active, setActive] = useState(true);
    setActiveState = setActive;
    return (
      <PortalProvider shouldAddRootHost={false}>
        <button type="button">Outside A</button>
        <button type="button">Outside B</button>
        <RetainedPanelActivity active={active}>
          <WebChat>
            <HoverCard>
              <HoverCardTrigger focusable accessibilityLabel="Context window">
                <span>trigger</span>
              </HoverCardTrigger>
              <HoverCardContent placement="top" role="dialog" accessibilityLabel="Context window">
                <span>25% used</span>
              </HoverCardContent>
            </HoverCard>
          </WebChat>
        </RetainedPanelActivity>
        <FloatingPanelPortalHost />
      </PortalProvider>
    );
  }

  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  act(() => root.render(<FocusHarness />));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    // Establish trusted keyboard (:focus-visible) modality while the panel is active.
    await userEvent.keyboard("{Tab}");
    const buttons = container.querySelectorAll("button");
    expect(buttons[0]?.matches(":focus-visible")).toBe(true);

    // Deactivate while keyboardFocusedRef was set, then click Outside B via pointer while hidden.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    act(() => setActiveState(false));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    await page.getByRole("button", { name: "Outside B" }).click();
    expect(buttons[1]?.matches(":focus-visible")).toBe(false);

    // Re-enable, hover the card open with the pointer, then blur Outside B without entering a new element.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    act(() => setActiveState(true));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    await page.getByRole("button", { name: "Context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();

    buttons[1]!.blur();
    // Wait past the 100 ms close grace plus the 80 ms FadeOut duration so an erroneous dismissal
    // finishes removing its exiting clone as well.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const openDialog = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(openDialog).not.toBeNull();
    expect(openDialog?.style.animationName).not.toBe("FadeOut");
  } finally {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

it("web preserves the 80 ms fade-out on normal dismissal while clearing exiting clones on panel deactivation", async () => {
  let activeTabState = "first";
  let setActiveTab!: (next: "first" | "second") => void;
  let onSecondTabCommit: (() => void) | null = null;
  let onFirstCardClose: (() => void) | null = null;
  let firstOpenState = false;

  function FirstTriggerLabel() {
    firstOpenState = useHoverCardOpen();
    return <span>first trigger</span>;
  }

  function FirstCardBody() {
    useLayoutEffect(
      () => () => {
        const callback = onFirstCardClose;
        onFirstCardClose = null;
        callback?.();
      },
      [],
    );
    return <span>25% used</span>;
  }

  function SecondTabProbe() {
    useLayoutEffect(() => {
      const notify = onSecondTabCommit;
      onSecondTabCommit = null;
      if (notify) queueMicrotask(() => queueMicrotask(notify));
    }, []);
    return null;
  }

  function FadeHarness() {
    const [tab, setTab] = useState<"first" | "second">("first");
    activeTabState = tab;
    setActiveTab = setTab;
    return (
      <PortalProvider shouldAddRootHost={false}>
        <button type="button">Outside</button>
        <HoverCard>
          <HoverCardTrigger focusable accessibilityLabel="Sidebar workspace">
            <span>sidebar trigger</span>
          </HoverCardTrigger>
          <HoverCardContent placement="right" role="dialog" accessibilityLabel="Sidebar workspace">
            <span>Workspace preview</span>
          </HoverCardContent>
        </HoverCard>
        <RetainedPanelActivity active={tab === "first"}>
          <WebChat>
            <HoverCard>
              <HoverCardTrigger focusable accessibilityLabel="First context window">
                <FirstTriggerLabel />
              </HoverCardTrigger>
              <HoverCardContent placement="top" role="dialog" accessibilityLabel="Context window">
                <FirstCardBody />
              </HoverCardContent>
            </HoverCard>
          </WebChat>
        </RetainedPanelActivity>
        <RetainedPanelActivity active={tab === "second"}>
          <WebChat>
            <HoverCard>
              <HoverCardTrigger focusable accessibilityLabel="Second context window">
                <span>second trigger</span>
              </HoverCardTrigger>
              <HoverCardContent placement="top" role="dialog" accessibilityLabel="Context window">
                <span>50% used</span>
              </HoverCardContent>
            </HoverCard>
          </WebChat>
        </RetainedPanelActivity>
        {tab === "second" ? <SecondTabProbe /> : null}
        <div data-testid="portal-host">
          <FloatingPanelPortalHost />
        </div>
      </PortalProvider>
    );
  }

  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  act(() => root.render(<FadeHarness />));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    const host = container.querySelector('[data-testid="portal-host"]')!;

    // 1. Cards outside retained panels keep Reanimated's 80 ms FadeOut on pointer dismissal.
    await page.getByRole("button", { name: "Sidebar workspace" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Sidebar workspace" })).toBeVisible();
    const outsideFade = observeNextFadeOutClone(host);
    try {
      await page.getByRole("button", { name: "Outside" }).hover();
      await expect(outsideFade.promise).resolves.toEqual({
        animationName: "FadeOut",
        animationDuration: "0.08s",
      });
    } finally {
      outsideFade.disconnect();
    }
    await expect.poll(() => host.querySelector('[role="dialog"]')).toBeNull();

    // 2. Normal dismissal inside an active retained panel also keeps the 80 ms FadeOut clone.
    await page.getByRole("button", { name: "First context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    const activeEscapeFade = observeNextFadeOutClone(host);
    try {
      await userEvent.keyboard("{Escape}");
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      await expect(activeEscapeFade.promise).resolves.toEqual({
        animationName: "FadeOut",
        animationDuration: "0.08s",
      });
    } finally {
      activeEscapeFade.disconnect();
    }
    await expect.poll(() => host.querySelector('[role="dialog"]')).toBeNull();

    // 3. Switching away while an already-dismissed clone is mid-FadeOut removes that clone before paint.
    await page.getByRole("button", { name: "Outside" }).hover();
    await page.getByRole("button", { name: "First context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    const midFade = observeNextFadeOutClone(host, { pause: true });
    try {
      await page.getByRole("button", { name: "Outside" }).hover();
      await expect(midFade.promise).resolves.toEqual({
        animationName: "FadeOut",
        animationDuration: "0.08s",
      });
    } finally {
      midFade.disconnect();
    }
    expect(host.querySelector<HTMLElement>('[role="dialog"]')?.style.animationName).toBe("FadeOut");

    await new Promise<void>((resolve) => {
      onSecondTabCommit = resolve;
      setTimeout(() => setActiveTab("second"), 0);
    });
    expect(activeTabState).toBe("second");
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    // Return to first tab cleanly.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    act(() => setActiveTab("first"));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

    // 4. Escape -> re-hover during the 80 ms FadeOut -> switch tabs and hover second meter leaves zero 25% clones.
    await page.getByRole("button", { name: "First context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    const reopenFade = observeNextFadeOutClone(host, { pause: true });
    try {
      await userEvent.keyboard("{Escape}");
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      await expect(reopenFade.promise).resolves.toEqual({
        animationName: "FadeOut",
        animationDuration: "0.08s",
      });
    } finally {
      reopenFade.disconnect();
    }
    await page.getByRole("button", { name: "Outside" }).hover();
    await page.getByRole("button", { name: "First context window" }).hover();
    await expect.poll(() => firstOpenState).toBe(true);
    // Both the in-flight Escape FadeOut clone and the reopened live card are mounted right before switching.
    expect(host.querySelectorAll('[role="dialog"]')).toHaveLength(2);

    await new Promise<void>((resolve) => {
      onSecondTabCommit = resolve;
      setTimeout(() => setActiveTab("second"), 0);
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    await page.getByRole("button", { name: "Second context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    for (let frame = 0; frame < 3; frame++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const dialogs = Array.from(host.querySelectorAll('[role="dialog"]'));
      expect(dialogs.map((d) => d.textContent)).toEqual(["50% used"]);
    }

    // 5. Closing the card and switching tabs in back-to-back commits before Reanimated's
    // MutationObserver reattaches the detached clone never leaks 25% used or overlaps cards.
    await page.getByRole("button", { name: "Outside" }).hover();
    await expect.poll(() => host.querySelector('[role="dialog"]')).toBeNull();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    act(() => setActiveTab("first"));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

    await page.getByRole("button", { name: "First context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    const cascadeTabFrames = createFrameSampler(() =>
      Array.from(host.querySelectorAll('[role="dialog"]')).map((d) => d.textContent),
    );
    onFirstCardClose = () => {
      setActiveTab("second");
      cascadeTabFrames.start();
    };
    await userEvent.keyboard("{Escape}");
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    expect(activeTabState).toBe("second");
    for (const texts of await cascadeTabFrames.promise) {
      expect(texts).not.toContain("25% used");
      expect(texts.length).toBeLessThanOrEqual(1);
    }

    await page.getByRole("button", { name: "Second context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    for (let frame = 0; frame < 3; frame++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const dialogs = Array.from(host.querySelectorAll('[role="dialog"]'));
      expect(dialogs.map((d) => d.textContent)).toEqual(["50% used"]);
    }
  } finally {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

it("web restores an open hover card after a Suspense boundary temporarily hides the portal host", async () => {
  let setSuspendedState!: (next: boolean) => void;
  let resumeSuspense: (() => void) | null = null;
  let suspensePromise: Promise<void> | null = null;
  let hookOpen = false;

  function TriggerStateProbe() {
    hookOpen = useHoverCardOpen();
    return <span>trigger</span>;
  }

  function MaybeSuspend({ suspended }: { suspended: boolean }) {
    if (suspended) {
      suspensePromise ??= new Promise<void>((resolve) => {
        resumeSuspense = () => {
          suspensePromise = null;
          resumeSuspense = null;
          resolve();
        };
      });
      throw suspensePromise;
    }
    return null;
  }

  function SuspenseHarness() {
    const [suspended, setSuspended] = useState(false);
    const [nullFallback, setNullFallback] = useState(false);
    setSuspendedState = setSuspended;
    setNullFallbackState = setNullFallback;
    return (
      <PortalProvider shouldAddRootHost={false}>
        <RetainedPanelActivity active>
          <WebChat>
            <HoverCard>
              <HoverCardTrigger focusable accessibilityLabel="Context window">
                <TriggerStateProbe />
              </HoverCardTrigger>
              <HoverCardContent placement="top" role="dialog" accessibilityLabel="Context window">
                <span>25% used</span>
              </HoverCardContent>
            </HoverCard>
          </WebChat>
        </RetainedPanelActivity>
        <div data-testid="portal-host">
          <Suspense fallback={nullFallback ? null : "loading"}>
            <MaybeSuspend suspended={suspended} />
            <FloatingPanelPortalHost />
          </Suspense>
        </div>
      </PortalProvider>
    );
  }

  let setNullFallbackState!: (next: boolean) => void;
  const visibleDialogs = (host: Element) =>
    Array.from(host.querySelectorAll<HTMLElement>('[role="dialog"]')).filter(
      (el) => el.offsetParent !== null,
    );

  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  act(() => root.render(<SuspenseHarness />));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    const host = container.querySelector('[data-testid="portal-host"]')!;
    await page.getByRole("button", { name: "Context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    expect(hookOpen).toBe(true);

    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    act(() => setSuspendedState(true));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    await expect.element(page.getByText("loading")).toBeVisible();
    expect(visibleDialogs(host)).toHaveLength(0);
    expect(hookOpen).toBe(true);

    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      setSuspendedState(false);
      resumeSuspense?.();
    });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

    expect(hookOpen).toBe(true);
    expect(visibleDialogs(host).map((d) => d.textContent)).toEqual(["25% used"]);
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();

    // Also cover fallback={null} where no fallback node insertion follows the hide commit.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    act(() => {
      setNullFallbackState(true);
      setSuspendedState(true);
    });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    expect(visibleDialogs(host)).toHaveLength(0);
    expect(hookOpen).toBe(true);

    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      setSuspendedState(false);
      resumeSuspense?.();
    });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

    expect(hookOpen).toBe(true);
    expect(visibleDialogs(host).map((d) => d.textContent)).toEqual(["25% used"]);
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
  } finally {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});
