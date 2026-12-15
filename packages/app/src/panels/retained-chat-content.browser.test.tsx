import { useToastHost } from "@/components/toast-host";
import { WorkspaceSessionFocus } from "@/workspace/focus";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { ChatSurface, useChatTimelineKey } from "./chat-surface";
import { getWorkspaceDeckEntryKey } from "@/screens/workspace/workspace-deck-retention";
import { WorkspacePaneContent } from "@/screens/workspace/workspace-pane-content";
import { usePaneContext } from "./pane-context";
import { useWorkspaceTabRename } from "@/screens/workspace/use-workspace-tab-rename";
import { useAgentInputDraft } from "@/composer/draft/input-draft";
import { Composer } from "@/composer";
import { ToastProvider } from "@/contexts/toast-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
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
import type { Root } from "react-dom/client";
import { createRegistriesRoot } from "@/core-actions/testing";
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
  ComposerEditingSession,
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
  root = createRegistriesRoot(container);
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
    function Source({
      workspaceRoot,
      active,
      workspaceKey = "host:workspace",
    }: {
      workspaceRoot: string;
      active: boolean;
      workspaceKey?: string;
    }) {
      const onOpenFile = useCallback(
        (target: InlinePathTarget) => {
          opened.push({ root: workspaceRoot, path: target.path });
        },
        [workspaceRoot],
      );
      return (
        <QueryClientProvider client={queryClient}>
          <ComposerEditingSessionsProvider>
            <WorkspaceComposerEditingSessionsProvider workspaceKey={workspaceKey} tabIds={["file"]}>
              <DiffDocumentWorkspaceCacheProvider workspaceKey={workspaceKey}>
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
    source.rerender(<Source workspaceRoot="/other" workspaceKey="host:other" active />);
    sheet.rerender(
      <QueryClientProvider client={queryClient}>{bridge(sheetContent)}</QueryClientProvider>,
    );
    const next = observations.get("pane")!;
    expect(next.cache).not.toBe(pane.cache);
    expect(observations.get("sheet")?.cache).toBe(next.cache);
    expect(observations.get("sheet")?.session).toBe(next.session);
    expect(next.session.getFullscreen()).toBe(false);
    expect(observations.get("sheet")?.active).toBe(true);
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

function observeFadeOut(card: HTMLElement, { pause = false } = {}) {
  let frame: number;
  const promise = new Promise<number | null>((resolve) => {
    const sample = () => {
      if (!card.isConnected) {
        resolve(null);
        return;
      }
      const animation = card
        .getAnimations()
        .find((candidate) => !(candidate instanceof CSSAnimation));
      if (!animation) {
        frame = requestAnimationFrame(sample);
        return;
      }
      if (pause) animation.pause();
      resolve(animation.effect!.getComputedTiming().duration as number);
    };
    frame = requestAnimationFrame(sample);
  });
  return { promise, disconnect: () => cancelAnimationFrame(frame) };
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
  let hookOpen = false;

  function TriggerLabel() {
    hookOpen = useHoverCardOpen();
    return <span>trigger</span>;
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
                  <span>25% used</span>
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
    // without leaving a fading card behind in host-a.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    act(() => switchHost("host-b"));
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(hostA.querySelector('[role="dialog"]')).toBeNull();
    expect(hostB.querySelector('[role="dialog"]')).not.toBeNull();

    const card = hostB.querySelector<HTMLElement>('[role="dialog"]')!;
    const fade = observeFadeOut(card, { pause: true });
    try {
      await userEvent.keyboard("{Escape}");
      expect(await fade.promise).toBe(80);
      expect(hookOpen).toBe(false);
      expect(card.inert).toBe(true);
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      act(() => switchHost("host-a"));
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      expect(hostB.querySelector('[role="dialog"]')).toBeNull();
      expect(hostA.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      fade.disconnect();
    }

    await page.getByRole("button", { name: "Outside" }).hover();
    await page.getByRole("button", { name: "Context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    expect(hostA.querySelector('[role="dialog"]')).not.toBeNull();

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
    // Wait past both the close grace period and fade duration.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const openDialog = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(openDialog).not.toBeNull();
    expect(openDialog?.inert).toBe(false);
  } finally {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

it("web preserves the 80 ms fade-out on normal dismissal while removing the fading card on panel deactivation", async () => {
  let setActiveTab!: (next: "first" | "second") => void;
  let onSecondTabCommit: (() => void) | null = null;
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
                <span>first trigger</span>
              </HoverCardTrigger>
              <HoverCardContent placement="top" role="dialog" accessibilityLabel="Context window">
                <span>25% used</span>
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

    // A normal pointer dismissal fades the same card and removes it when the fade ends.
    await page.getByRole("button", { name: "Sidebar workspace" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Sidebar workspace" })).toBeVisible();
    const sidebarCard = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const outsideFade = observeFadeOut(sidebarCard);
    try {
      await page.getByRole("button", { name: "Outside" }).hover();
      expect(await outsideFade.promise).toBe(80);
      expect(host.querySelector('[role="dialog"]')).toBe(sidebarCard);
    } finally {
      outsideFade.disconnect();
    }
    await expect.poll(() => host.querySelector('[role="dialog"]')).toBeNull();

    // Reopening during a dismissal cancels the fade without duplicating the card.
    const trigger = page.getByRole("button", { name: "First context window" });
    await trigger.hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    const firstCard = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const reopenFade = observeFadeOut(firstCard, { pause: true });
    try {
      await userEvent.keyboard("{Escape}");
      expect(await reopenFade.promise).toBe(80);
      await page.getByRole("button", { name: "Outside" }).hover();
      await trigger.hover();
      await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
      expect(Array.from(host.querySelectorAll('[role="dialog"]'))).toEqual([firstCard]);
    } finally {
      reopenFade.disconnect();
    }

    // Switching tabs during the fade removes the card in the tab switch commit.
    const midFade = observeFadeOut(firstCard, { pause: true });
    try {
      await userEvent.keyboard("{Escape}");
      expect(await midFade.promise).toBe(80);
      await new Promise<void>((resolve) => {
        onSecondTabCommit = resolve;
        setTimeout(() => setActiveTab("second"), 0);
      });
      expect(host.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      midFade.disconnect();
    }

    await page.getByRole("button", { name: "Second context window" }).hover();
    await expect.element(page.getByRole("dialog", { name: "Context window" })).toBeVisible();
    expect(Array.from(host.querySelectorAll('[role="dialog"]')).map((d) => d.textContent)).toEqual([
      "50% used",
    ]);
  } finally {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

const SIBLING_STACK_STYLE = {
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: 8,
} as const;

it("web fades out a sibling hover card when switching triggers and removes both cards on tab deactivation", async () => {
  let setActiveTab!: (next: "first" | "second") => void;
  let onSecondTabCommit: (() => void) | null = null;
  function SecondTabProbe() {
    useLayoutEffect(() => {
      const notify = onSecondTabCommit;
      onSecondTabCommit = null;
      if (notify) queueMicrotask(notify);
    }, []);
    return <span data-testid="sibling-second-tab-probe">second tab</span>;
  }

  function SiblingHarness() {
    const [tab, setTab] = useState<"first" | "second">("first");
    setActiveTab = setTab;
    return (
      <PortalProvider shouldAddRootHost={false}>
        <RetainedPanelActivity active={tab === "first"}>
          <WebChat>
            <div style={SIBLING_STACK_STYLE}>
              <HoverCard>
                <HoverCardTrigger focusable accessibilityLabel="Sibling A">
                  <span>sibling A</span>
                </HoverCardTrigger>
                <HoverCardContent
                  placement="right"
                  role="dialog"
                  accessibilityLabel="Sibling A card"
                >
                  <span>Card A</span>
                </HoverCardContent>
              </HoverCard>
              <HoverCard>
                <HoverCardTrigger focusable accessibilityLabel="Sibling B">
                  <span>sibling B</span>
                </HoverCardTrigger>
                <HoverCardContent
                  placement="right"
                  role="dialog"
                  accessibilityLabel="Sibling B card"
                >
                  <span>Card B</span>
                </HoverCardContent>
              </HoverCard>
            </div>
          </WebChat>
        </RetainedPanelActivity>
        <RetainedPanelActivity active={tab === "second"}>
          <WebChat>
            <span>second tab content</span>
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
  act(() => root.render(<SiblingHarness />));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    const host = container.querySelector('[data-testid="portal-host"]')!;
    const triggerA = page.getByRole("button", { name: "Sibling A" });
    const triggerB = page.getByRole("button", { name: "Sibling B" });

    // Moving directly from sibling trigger A to B opens B immediately while A fades out over 80 ms.
    await triggerA.hover();
    await expect.element(page.getByRole("dialog", { name: "Sibling A card" })).toBeVisible();
    const cardA = host.querySelector<HTMLElement>('[role="dialog"][aria-label="Sibling A card"]')!;
    expect(cardA.inert).toBe(false);

    const fadeA = observeFadeOut(cardA, { pause: true });
    try {
      await triggerB.hover();
      await expect.element(page.getByRole("dialog", { name: "Sibling B card" })).toBeVisible();
      expect(await fadeA.promise).toBe(80);

      const cardB = host.querySelector<HTMLElement>(
        '[role="dialog"][aria-label="Sibling B card"]',
      )!;
      expect(cardB.inert).toBe(false);
      expect(cardA.isConnected).toBe(true);
      expect(cardA.inert).toBe(true);
      expect(Array.from(host.querySelectorAll('[role="dialog"]'))).toEqual([cardA, cardB]);

      const fadeAAnimation = cardA
        .getAnimations()
        .find((candidate) => !(candidate instanceof CSSAnimation));
      expect(fadeAAnimation).not.toBeUndefined();
      fadeAAnimation!.play();
      await expect
        .poll(() => Array.from(host.querySelectorAll('[role="dialog"]')))
        .toEqual([cardB]);
    } finally {
      fadeA.disconnect();
    }

    // Switching tabs while a sibling card is mid-fade and the replacement card is open removes both
    // in the deactivation commit.
    const cardB = host.querySelector<HTMLElement>('[role="dialog"][aria-label="Sibling B card"]')!;
    const fadeB = observeFadeOut(cardB, { pause: true });
    try {
      await triggerA.hover();
      await expect.element(page.getByRole("dialog", { name: "Sibling A card" })).toBeVisible();
      expect(await fadeB.promise).toBe(80);
      const nextCardA = host.querySelector<HTMLElement>(
        '[role="dialog"][aria-label="Sibling A card"]',
      )!;
      expect(nextCardA.inert).toBe(false);
      expect(cardB.inert).toBe(true);
      expect(host.querySelectorAll('[role="dialog"]')).toHaveLength(2);

      const snapshot = await new Promise<{ secondTabMounted: boolean; dialogCount: number }>(
        (resolve) => {
          onSecondTabCommit = () => {
            resolve({
              secondTabMounted:
                container.querySelector('[data-testid="sibling-second-tab-probe"]') !== null,
              dialogCount: host.querySelectorAll('[role="dialog"]').length,
            });
          };
          setTimeout(() => setActiveTab("second"), 0);
        },
      );
      expect(snapshot).toEqual({ secondTabMounted: true, dialogCount: 0 });
    } finally {
      fadeB.disconnect();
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

const metrics = {
  frame: { x: 0, y: 0, width: 500, height: 800 },
  insets: { top: 0, bottom: 0, left: 0, right: 0 },
};
it("keeps the native shell and ready dock while replacing the list, editor and workspace actions", async () => {
  const client = new QueryClient();
  const mounts = { shell: 0, dock: 0, timeline: 0 };
  const sent: string[] = [];
  const caches: unknown[] = [];
  let rename!: ReturnType<typeof useWorkspaceTabRename>;
  let errors!: ReturnType<typeof useToastHost>;
  let submitHandler: (entry: string) => Promise<void> = async (entry) => {
    sent.push(entry);
  };
  function Timeline() {
    const { workspaceId } = usePaneContext();
    useLayoutEffect(() => {
      mounts.timeline++;
    }, []);
    return <span>{workspaceId}</span>;
  }
  function ReadyChat() {
    const { serverId, workspaceId, tabId, target } = usePaneContext();
    const agentId = target.kind === "agent" ? target.agentId : tabId;
    const timelineKey = useChatTimelineKey({
      serverId,
      workspaceId,
      tabId,
      agentId,
      draftId: target.kind === "draft" ? target.draftId : undefined,
    });
    const session = useComposerEditingSession("chat");
    const submit = useCallback(
      async ({ text }: { text: string }) => {
        await submitHandler([serverId, agentId, text].join("/"));
      },
      [serverId, agentId],
    );
    errors = useToastHost(workspaceId);
    const draft = useAgentInputDraft({ draftKey: "agent:" + serverId + ":" + agentId });
    const cache = useDiffDocumentWorkspaceCache();
    useLayoutEffect(() => {
      caches.push(cache);
    }, [cache]);
    return (
      <ChatSurface
        serverId={serverId}
        timelineKey={timelineKey}
        editingSession={session}
        disabled={false}
        fullscreen={false}
      >
        <Timeline />
        <DockProbe>
          <Composer
            serverId={serverId}
            workspaceId={workspaceId}
            agentId={agentId}
            editingSession={session}
            isPaneFocused
            textSource={draft.textSource}
            textReplacement={draft.textReplacement}
            onChangeText={draft.editText}
            attachments={draft.attachments}
            onChangeAttachments={draft.setAttachments}
            cwd="/workspace"
            getDraftRevision={draft.getRevision}
            clearDraft={draft.clear}
            onRestoreDraftText={draft.restoreText}
            onSubmitMessage={submit}
          />
        </DockProbe>
        {null}
      </ChatSurface>
    );
  }
  function DockProbe({ children }: { children: React.ReactNode }) {
    useLayoutEffect(() => {
      mounts.dock++;
    }, []);
    return children;
  }
  function Shell({ serverId, workspaceId }: { serverId: string; workspaceId: string }) {
    useLayoutEffect(() => {
      mounts.shell++;
    }, []);
    const workspaceKey = serverId + ":" + workspaceId;
    const tabId = "shared";
    const { slotKeys } = useMountedTabSet({
      workspaceKey,
      activeChat: true,
      activeTabId: tabId,
      allTabIds: [tabId],
      cap: 3,
    });
    const slotKey = slotKeys.get(tabId);
    rename = useWorkspaceTabRename({
      workspaceKey,
      normalizedServerId: serverId,
      client: null,
      queryClient: client,
      terminalsQueryKey: [],
      terminalsData: undefined,
    });
    const content = React.useMemo<
      React.ComponentProps<typeof WorkspacePaneContent>["content"]
    >(() => {
      const noop = () => {};
      return {
        key: workspaceKey + ":" + tabId,
        Component: ReadyChat,
        paneContextValue: {
          serverId,
          workspaceId,
          tabId,
          host: "main",
          target: { kind: "agent", agentId: workspaceId },
          state: undefined,
          openTab: noop,
          openPreferredTarget: noop,
          closeCurrentTab: noop,
          retargetCurrentTab: noop,
          setCurrentTabState: noop,
          openFileInWorkspace: noop,
          openImportSheet: noop,
        },
      };
    }, [workspaceKey, serverId, workspaceId]);
    return (
      <WorkspaceComposerEditingSessionsProvider workspaceKey={workspaceKey} tabIds={[tabId]}>
        <DiffDocumentWorkspaceCacheProvider workspaceKey={workspaceKey}>
          <WorkspacePaneContent
            key={slotKey}
            slotKey={slotKey}
            isPaneFocused
            isWorkspaceFocused
            content={content}
          />
        </DiffDocumentWorkspaceCacheProvider>
      </WorkspaceComposerEditingSessionsProvider>
    );
  }
  async function show(workspaceId: string, serverId = "host") {
    const key = getWorkspaceDeckEntryKey({ serverId, workspaceId }, true, 1);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <SafeAreaProvider initialMetrics={metrics}>
            <KeyboardShiftProvider>
              <ViewportProvider>
                <ToastProvider>
                  <ComposerEditingSessionsProvider>
                    <Shell key={key} serverId={serverId} workspaceId={workspaceId} />
                  </ComposerEditingSessionsProvider>
                </ToastProvider>
              </ViewportProvider>
            </KeyboardShiftProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      ),
    );
  }
  await show("A");
  const input = page.getByRole("textbox", { name: "Message agent..." });
  const first = input.element();
  await userEvent.type(input, "draft A");
  const startRename = () =>
    rename.handleRenameTab({
      kind: "agent",
      tabId: "shared",
      key: "shared",
      target: { kind: "agent", agentId: "A" },
    });
  act(startRename);
  expect(rename.renamingTab?.id).toBe("A");
  const old = rename;
  const previousErrors = errors.api;
  act(() => {
    previousErrors.error("Only in A");
  });
  expect(errors.toast?.content).toBe("Only in A");
  await show("B");
  expect(mounts).toEqual({ shell: 1, dock: 1, timeline: 2 });
  expect(caches[1]).not.toBe(caches[0]);
  expect(rename.renamingTab).toBeNull();
  expect(input.element()).not.toBe(first);
  expect(errors.toast).toBeNull();
  act(() => {
    previousErrors.error("Late error from A");
  });
  expect(errors.toast).toBeNull();
  await expect.element(input).toHaveValue("");
  await userEvent.type(input, "send B");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => sent).toEqual(["host/B/send B"]);
  await show("A");
  act(() =>
    old.handleRenameTab({
      kind: "agent",
      tabId: "shared",
      key: "shared",
      target: { kind: "agent", agentId: "A" },
    }),
  );
  expect(rename.renamingTab).toBeNull();
  await expect.element(input).toHaveValue("draft A");
  expect(mounts).toEqual({ shell: 1, dock: 1, timeline: 3 });
  await show("A", "other");
  await expect.element(input).toHaveValue("");
  expect(mounts).toEqual({ shell: 2, dock: 2, timeline: 4 });

  // Failed in-flight sends restore A's draft without touching B's live input.
  await show("A");
  let rejectPendingSend!: (reason?: unknown) => void;
  submitHandler = () =>
    new Promise<void>((_resolve, reject) => {
      rejectPendingSend = reject;
    });
  await userEvent.type(input, "retry me");
  await userEvent.keyboard("{Enter}");
  await expect.element(input).toHaveValue("");
  await show("B");
  await expect.element(input).toHaveValue("");
  await act(async () => {
    rejectPendingSend(new Error("offline"));
  });
  await expect.element(input).toHaveValue("");
  await show("A");
  await expect.element(input).toHaveValue("draft Aretry me");

  // Also restore live when switching A -> B -> A before the failure arrives.
  await userEvent.keyboard("{Enter}");
  await expect.element(input).toHaveValue("");
  await show("B");
  await show("A");
  await act(async () => {
    rejectPendingSend(new Error("still offline"));
  });
  await expect.element(input).toHaveValue("draft Aretry me");
});

it("moves session focus to the new agent or terminal and clears both behind a gate", () => {
  const serverId = "rebound-host";
  const { initializeSession, clearSession, getSession } = useSessionStore.getState();
  initializeSession(serverId, null);
  function show(tab: React.ComponentProps<typeof WorkspaceSessionFocus>["tab"]) {
    act(() => root.render(tab ? <WorkspaceSessionFocus serverId={serverId} tab={tab} /> : null));
    return getSession(serverId);
  }
  try {
    expect(show({ target: { kind: "agent", agentId: "A" } })?.focusedAgentId).toBe("A");
    expect(show({ target: { kind: "agent", agentId: "B" } })?.focusedAgentId).toBe("B");
    expect(show({ target: { kind: "terminal", terminalId: "C" } })).toMatchObject({
      focusedAgentId: null,
      focusedTerminalId: "C",
    });
    expect(show(null)).toMatchObject({ focusedAgentId: null, focusedTerminalId: null });
  } finally {
    clearSession(serverId);
  }
});

it("preserves the timeline on draft promotion but replaces it on retarget", async () => {
  const client = new QueryClient();
  const mounts = { timeline: 0, composer: 0 };
  function Timeline({ label }: { label: string }) {
    useLayoutEffect(() => {
      mounts.timeline++;
    }, []);
    return <div data-testid="chat-timeline">{label}</div>;
  }
  function DockComposer() {
    useLayoutEffect(() => {
      mounts.composer++;
    }, []);
    return <div data-testid="chat-composer" />;
  }
  function Surface({
    workspaceId = "workspace",
    agentId,
    draftId,
  }: {
    workspaceId?: string;
    agentId: string;
    draftId?: string;
  }) {
    const [session] = useState(() => new ComposerEditingSession());
    const timelineKey = useChatTimelineKey({
      serverId: "server",
      workspaceId,
      tabId: "tab",
      agentId,
      draftId,
    });
    return (
      <QueryClientProvider client={client}>
        <SafeAreaProvider initialMetrics={metrics}>
          <KeyboardShiftProvider>
            <ViewportProvider>
              <ToastProvider>
                <ChatSurface
                  serverId="server"
                  timelineKey={timelineKey}
                  editingSession={session}
                  disabled={false}
                  fullscreen={false}
                >
                  <Timeline label={workspaceId + ":" + (draftId ?? agentId)} />
                  <DockComposer />
                  {null}
                </ChatSurface>
              </ToastProvider>
            </ViewportProvider>
          </KeyboardShiftProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    );
  }
  const render = (props: React.ComponentProps<typeof Surface>) =>
    act(() => root.render(<Surface {...props} />));

  render({ agentId: "tab", draftId: "draft" });
  const initialTimeline = container.querySelector('[data-testid="chat-timeline"]');
  const initialComposer = container.querySelector('[data-testid="chat-composer"]');
  expect(initialTimeline?.textContent).toBe("workspace:draft");
  expect(mounts).toEqual({ timeline: 1, composer: 1 });

  render({ agentId: "created" });
  expect(container.querySelector('[data-testid="chat-timeline"]')).toBe(initialTimeline);
  expect(initialTimeline?.textContent).toBe("workspace:created");
  expect(container.querySelector('[data-testid="chat-composer"]')).toBe(initialComposer);
  expect(mounts).toEqual({ timeline: 1, composer: 1 });

  render({ agentId: "other" });
  const retargetedTimeline = container.querySelector('[data-testid="chat-timeline"]');
  expect(retargetedTimeline).not.toBe(initialTimeline);
  expect(retargetedTimeline?.textContent).toBe("workspace:other");
  expect(container.querySelector('[data-testid="chat-composer"]')).toBe(initialComposer);
  expect(mounts).toEqual({ timeline: 2, composer: 1 });

  render({ workspaceId: "workspace-2", agentId: "other" });
  const switchedTimeline = container.querySelector('[data-testid="chat-timeline"]');
  expect(switchedTimeline).not.toBe(retargetedTimeline);
  expect(switchedTimeline?.textContent).toBe("workspace-2:other");
  expect(container.querySelector('[data-testid="chat-composer"]')).toBe(initialComposer);
  expect(mounts).toEqual({ timeline: 3, composer: 1 });
});
