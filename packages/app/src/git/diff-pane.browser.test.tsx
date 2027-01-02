import React, { act, useState } from "react";
import { Dimensions } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { createRegistriesRoot } from "@/core-actions/testing";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, page } from "vitest/browser";
import { DiffDocument } from "@/git/diff-document";
import { RetainedPanel, useRetainedPanelActive } from "@/components/retained-panel";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-context";
import { WorkspaceScreenModelProvider } from "@/workspace/context";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import { ChangesSurface } from "@/git/diff-pane";
import {
  checkoutCommitFileDiffQueryKey,
  checkoutCommitsQueryKey,
  checkoutDiffQueryKey,
  checkoutStatusQueryKey,
} from "@/git/query-keys";
import {
  resetWorkingDiffComparisons,
  selectWorkingDiffComparison,
} from "@/git/working-diff-comparison";
import { commitDiffPanelRegistration } from "@/panels/diff-panel";
import { defaultChangesState, type ChangesState } from "@/panels/changes/state";
import { PaneFocusProvider, PaneProvider } from "@/panels/pane-context";
import { workspaceRef } from "@/workspace/ref";
import {
  addReviewDraftComment,
  buildReviewDraftKey,
  getReviewDraftComments,
  resetReviewDraftStore,
} from "@/review";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { ExplorerFrame } from "@/screens/workspace/explorer-sidebar/frame";
import { makeShellIntent } from "@/screens/workspace/explorer-sidebar/testing";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import { usePanelStore } from "@/stores/panel-store";
import { DragProvider, DropZone, type DropContext } from "@/dnd";
import { dragElementTo, elementCenter } from "@/dnd/testing";
import type { WorkspaceFileDragPayload } from "@/attachments/workspace-file-drag";
import {
  INLINE_REVIEW_EDITOR_HEIGHT,
  INLINE_REVIEW_GAP,
  INLINE_REVIEW_VERTICAL_PADDING,
} from "@/review/geometry";
import {
  CHANGES_PREFERENCES_QUERY_KEY,
  DEFAULT_CHANGES_PREFERENCES,
} from "@/hooks/use-changes-preferences/storage";
import { useSessionStore } from "@/stores/session-store";
import { testPane } from "@/test/pane";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SAMPLE_FILE: ParsedDiffFile = {
  path: "src/app.ts",
  isNew: false,
  isDeleted: false,
  additions: 1,
  deletions: 1,
  hunks: [
    {
      oldStart: 1,
      oldCount: 2,
      newStart: 1,
      newCount: 2,
      lines: [
        { type: "header", content: "@@ -1,2 +1,2 @@" },
        { type: "context", content: "const a = 1;" },
        { type: "remove", content: "const b = 2;" },
        { type: "add", content: "const b = 3;" },
      ],
    },
  ],
};

const SECOND_FILE: ParsedDiffFile = {
  path: "src/second.ts",
  isNew: false,
  isDeleted: false,
  additions: 12,
  deletions: 0,
  hunks: [
    {
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 13,
      lines: [
        { type: "header", content: "@@ -1,1 +1,13 @@" },
        { type: "context", content: "export const start = 0;" },
        ...Array.from({ length: 12 }, (_, idx) => ({
          type: "add" as const,
          content: `export const line_${idx} = ${idx};`,
        })),
      ],
    },
  ],
};

const TALL_SAMPLE_FILE: ParsedDiffFile = {
  ...SAMPLE_FILE,
  hunks: [
    {
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 41,
      lines: [
        { type: "header", content: "@@ -1,1 +1,41 @@" },
        { type: "add", content: `export const wide_line = "${"x".repeat(220)}";` },
        ...Array.from({ length: 40 }, (_, idx) => ({
          type: "add" as const,
          content: `export const row_${idx} = ${idx};`,
        })),
      ],
    },
  ],
};

const SCROLLABLE_REVIEW_FILE: ParsedDiffFile = {
  ...SAMPLE_FILE,
  path: "src/long.ts",
  additions: 90,
  deletions: 0,
  hunks: [
    {
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 91,
      lines: [
        { type: "header", content: "@@ -1,1 +1,91 @@" },
        { type: "context", content: "export const start = 0;" },
        ...Array.from({ length: 90 }, (_, idx) => ({
          type: "add" as const,
          content: `export const line_${idx} = ${idx};`,
        })),
      ],
    },
  ],
};

const SILENT_TOASTS: ToastApi = {
  show: () => () => {},
  copied: () => {},
  error: () => {},
};

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const BOTTOM_CLEARANCE_INSETS = { top: 0, right: 0, bottom: 80, left: 0 };
const TREE_DROP_ROW_STYLE: React.CSSProperties = { display: "flex", flex: 1, height: "100%" };
const TREE_DROP_PANE_STYLE: React.CSSProperties = { flex: 1 };
const TREE_DROP_ZONE_STYLE = { width: 200, height: 200 };
const ACCEPTS_WORKSPACE_FILE = ["workspace-file"] as const;

const COMMIT_PANE = testPane({
  workspace: workspaceRef("srv-1", "ws-1"),
  tabId: "commit-tab",
  target: { kind: "commit_diff", sha: "abc1234" },
});

const FOCUSED_PANE = {
  isWorkspaceFocused: true,
  isPaneFocused: true,
  isInteractive: true,
  focusPane: () => {},
};

function TestProviders({
  queryClient,
  withBottomClearance = false,
  children,
}: {
  queryClient: QueryClient;
  withBottomClearance?: boolean;
  children: React.ReactNode;
}) {
  const [model] = useState(() => createTestWorkspaceScreenModel(workspaceRef("srv-1", "ws-1")));
  return (
    <SafeAreaInsetsContext.Provider
      value={withBottomClearance ? BOTTOM_CLEARANCE_INSETS : ZERO_INSETS}
    >
      <ViewportProvider>
        <QueryClientProvider client={queryClient}>
          <ToastApiProvider api={SILENT_TOASTS}>
            <PortalProvider>
              <DragProvider>
                <WorkspaceScreenModelProvider model={model}>
                  {children}
                </WorkspaceScreenModelProvider>
              </DragProvider>
            </PortalProvider>
          </ToastApiProvider>
        </QueryClientProvider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

let root: ReturnType<typeof createRegistriesRoot> | null = null;
let container: HTMLDivElement | null = null;
/** Scroll positions outlive a mounted tab, so each test opens its own. */
let changesTabId: string;
let testCount = 0;

beforeEach(() => {
  vi.stubGlobal("React", React);
  resetReviewDraftStore();
  resetWorkingDiffComparisons();
  changesTabId = `changes-tab-${(testCount += 1)}`;
  useSessionStore.setState((state) => ({ ...state, sessions: {} }));
  selectWorkingDiffComparison({
    serverId: "srv-1",
    workspaceId: "ws-1",
    cwd: "/repo",
    comparison: "uncommitted",
  });
  container = document.createElement("div");
  container.style.cssText = "width: 900px; height: 700px; display: flex; flex-direction: column;";
  document.body.appendChild(container);
  root = createRegistriesRoot(container);
});

afterEach(() => {
  act(() => {
    const input = document.querySelector<HTMLElement>('[data-testid="inline-review-editor-input"]');
    input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
  resetReviewDraftStore();
  resetWorkingDiffComparisons();
  useSessionStore.setState((state) => ({ ...state, sessions: {} }));
  vi.unstubAllGlobals();
});

function seedWorkingDiffQueryClient(files: ParsedDiffFile[] = [SAMPLE_FILE]) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(checkoutStatusQueryKey("srv-1", "/repo"), {
    requestId: "status-1",
    cwd: "/repo",
    isGit: true,
    hasRemote: false,
    currentBranch: "main",
    baseRef: "origin/main",
    comparisonBaseRef: "origin/main",
    remoteUrl: null,
    error: null,
  });
  queryClient.setQueryData(
    checkoutDiffQueryKey("srv-1", "/repo", "uncommitted", undefined, false),
    {
      requestId: "diff-1",
      cwd: "/repo",
      files,
      error: null,
    },
  );
  return queryClient;
}

const TOUCH_TEST_FILES: ParsedDiffFile[] = [TALL_SAMPLE_FILE];
const TOUCH_TEST_DISPLAY_PREFERENCES = {
  layout: "unified" as const,
  wrapLines: false,
  codeFontSize: 12,
  monoFontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
};
const TOUCH_TEST_OVERLAY_STYLE: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 100,
};
const EMPTY_COMMENTS_BY_TARGET = new Map();
const NOOP = () => {};

interface TouchOverlayLog {
  startedKeys: string[];
  overlayClicks: number;
}

function createTouchOverlayLog(): TouchOverlayLog {
  return { startedKeys: [], overlayClicks: 0 };
}

function TouchReviewOverlayHarness({
  queryClient,
  log,
}: {
  queryClient: QueryClient;
  log: TouchOverlayLog;
}) {
  const [overlayVisible, setOverlayVisible] = useState(false);
  const [collapsedPaths, setCollapsedPaths] = useState<string[]>([]);
  const showOverlayOnNextFrame = React.useCallback(() => {
    setOverlayVisible(true);
  }, []);
  const handleOverlayClick = React.useCallback(() => {
    log.overlayClicks += 1;
  }, [log]);
  const collapseState = React.useMemo(
    () => ({ paths: collapsedPaths, onChange: setCollapsedPaths }),
    [collapsedPaths],
  );
  const mode = React.useMemo(
    () => ({
      kind: "working" as const,
      reviewActions: {
        commentsByTarget: EMPTY_COMMENTS_BY_TARGET,
        editor: null,
        onChangeEditorBody: NOOP,
        onStartComment: (target: { key: string }) => {
          log.startedKeys.push(target.key);
          requestAnimationFrame(showOverlayOnNextFrame);
        },
        onEditComment: NOOP,
        onCancelEditor: NOOP,
        onSaveEditor: NOOP,
        onDeleteComment: NOOP,
      },
    }),
    [log, showOverlayOnNextFrame],
  );
  return (
    <TestProviders queryClient={queryClient}>
      <DiffDocument
        files={TOUCH_TEST_FILES}
        displayPreferences={TOUCH_TEST_DISPLAY_PREFERENCES}
        collapseState={collapseState}
        mode={mode}
      />
      {overlayVisible ? (
        <button
          type="button"
          data-testid="mounted-review-overlay"
          onClick={handleOverlayClick}
          style={TOUCH_TEST_OVERLAY_STYLE}
        >
          Overlay
        </button>
      ) : null}
    </TestProviders>
  );
}

const TEST_WORKSPACE = workspaceRef("srv-1", "ws-1");

const PHONE_SHELL = makeShellIntent({ trailingWantedOpen: false });

function PanelActivityProbe() {
  return <span data-testid="panel-activity">{String(useRetainedPanelActive())}</span>;
}

describe("Changes in the phone Explorer sidebar", () => {
  function Phone({
    queryClient,
    workspaceActive = true,
    tabId = changesTabId,
  }: {
    queryClient: QueryClient;
    workspaceActive?: boolean;
    tabId?: string;
  }) {
    const [changesState, setChangesState] = useState<ChangesState>(defaultChangesState);
    return (
      <TestProviders queryClient={queryClient}>
        <ShellLayoutProvider intent={PHONE_SHELL} reconcileOverlayStore={false}>
          <MobilePanelsProvider>
            <ExplorerFrame isWorkspaceActive={workspaceActive} persistenceKey="srv-1:ws-1">
              <PanelActivityProbe />
              <ChangesSurface
                workspace={TEST_WORKSPACE}
                tabId={tabId}
                cwd="/repo"
                presentation="diff"
                state={changesState}
                onStateChange={setChangesState}
              />
            </ExplorerFrame>
          </MobilePanelsProvider>
        </ShellLayoutProvider>
      </TestProviders>
    );
  }

  const diff = () => container?.querySelector('[data-testid="git-diff-canvas-root"]') ?? null;
  const activity = () => container?.querySelector('[data-testid="panel-activity"]')?.textContent;

  async function openSidebar() {
    await act(async () => usePanelStore.getState().showMobileFileExplorer());
    await expect.poll(activity).toBe("true");
  }

  async function closeSidebar() {
    await act(async () => usePanelStore.getState().showMobileAgent());
    await expect.poll(activity).toBe("false");
  }

  beforeEach(async () => {
    await page.viewport(390, 844);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);
    usePanelStore.getState().showMobileAgent();
  });

  afterEach(() => usePanelStore.getState().showMobileAgent());

  it("keeps the opened diff mounted while closed and releases it with its workspace", async () => {
    const queryClient = seedWorkingDiffQueryClient();
    await act(async () => root?.render(<Phone queryClient={queryClient} />));
    // Nobody has opened the sidebar, so there is no diff to keep.
    expect(diff()).toBeNull();

    await openSidebar();
    await expect.poll(() => diff() !== null).toBe(true);
    const opened = diff();

    await closeSidebar();
    expect(diff()).toBe(opened);
    await openSidebar();
    expect(diff()).toBe(opened);

    await closeSidebar();
    await act(async () =>
      root?.render(<Phone queryClient={queryClient} workspaceActive={false} />),
    );
    expect(diff()).toBeNull();

    // Coming back to the workspace does not rebuild a diff behind the closed sidebar.
    await act(async () => root?.render(<Phone queryClient={queryClient} />));
    expect(diff()).toBeNull();
    await openSidebar();
    await expect.poll(() => diff() !== null).toBe(true);
  });

  it("returns a tab to its scroll position after a phone unmounts its workspace", async () => {
    const queryClient = seedWorkingDiffQueryClient([TALL_SAMPLE_FILE, SECOND_FILE]);
    const scroller = () =>
      container?.querySelector<HTMLDivElement>('[data-testid="git-diff-scroll"]') ?? null;
    await act(async () => root?.render(<Phone queryClient={queryClient} />));
    await openSidebar();
    await expect
      .poll(() => {
        const element = scroller();
        return element ? element.scrollHeight - element.clientHeight : 0;
      })
      .toBeGreaterThanOrEqual(120);
    act(() => {
      scroller()!.scrollTop = 120;
      scroller()!.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => scroller()?.scrollTop).toBe(120);

    await act(async () => root?.render(null));
    usePanelStore.getState().showMobileAgent();
    await act(async () => root?.render(<Phone queryClient={queryClient} />));
    await openSidebar();
    await expect.poll(() => scroller()?.scrollTop).toBe(120);

    // Another tab on the same diff has its own position.
    await act(async () => root?.render(null));
    await act(async () => root?.render(<Phone queryClient={queryClient} tabId="other-tab" />));
    await openSidebar();
    await expect.poll(() => scroller()?.scrollTop).toBe(0);
  });
});

describe("inactive DiffDocument unmounting", () => {
  it("unmounts DiffDocument when its RetainedPanel becomes inactive while preserving collapse and review draft state", async () => {
    const queryClient = seedWorkingDiffQueryClient();
    const reviewDraftKey = buildReviewDraftKey({
      serverId: "srv-1",
      workspaceId: "ws-1",
      cwd: "/repo",
      mode: "uncommitted",
      baseRef: "origin/main",
      ignoreWhitespace: false,
    });
    addReviewDraftComment({
      key: reviewDraftKey,
      comment: {
        filePath: "src/app.ts",
        side: "new",
        lineNumber: 2,
        body: "Keep this draft comment across panel switch",
      },
    });

    function Host({ active }: { active: boolean }) {
      const [changesState, setChangesState] = useState<ChangesState>(() => ({
        ...defaultChangesState,
        collapsedFilePaths: ["src/app.ts"],
      }));
      return (
        <TestProviders queryClient={queryClient}>
          <RetainedPanel active={active}>
            <ChangesSurface
              workspace={TEST_WORKSPACE}
              tabId={changesTabId}
              cwd="/repo"
              presentation="diff"
              state={changesState}
              onStateChange={setChangesState}
            />
          </RetainedPanel>
        </TestProviders>
      );
    }

    act(() => root?.render(<Host active />));
    await expect
      .poll(() => container?.querySelector('[data-testid="git-diff-canvas-root"]') !== null)
      .toBe(true);
    await expect
      .poll(() => container?.querySelector('[data-testid="diff-file-0"]') !== null)
      .toBe(true);

    await act(async () => {
      root?.render(<Host active={false} />);
    });
    expect(container?.querySelector('[data-testid="git-diff-canvas-root"]')).toBeNull();
    expect(container?.querySelector('[data-testid="diff-file-0"]')).toBeNull();
    expect(getReviewDraftComments(reviewDraftKey)).toHaveLength(1);
    expect(getReviewDraftComments(reviewDraftKey)?.[0]?.body).toBe(
      "Keep this draft comment across panel switch",
    );

    await act(async () => {
      root?.render(<Host active />);
    });
    await expect
      .poll(() => container?.querySelector('[data-testid="git-diff-canvas-root"]') !== null)
      .toBe(true);
    await expect
      .poll(() => container?.querySelector('[data-testid="diff-file-0"]') !== null)
      .toBe(true);
    expect(getReviewDraftComments(reviewDraftKey)).toHaveLength(1);
  });

  it("unmounts CommitDiffPanel DiffDocument when its RetainedPanel becomes inactive", async () => {
    useSessionStore.setState((state) => ({
      ...state,
      sessions: {
        ...state.sessions,
        "srv-1": {
          serverInfo: {
            features: {
              commitsList: true,
              commitBaseClassification: true,
            },
          },
          workspaces: new Map([
            [
              "ws-1",
              {
                id: "ws-1",
                workspaceDirectory: "/repo",
              },
            ],
          ]),
        } as unknown as (typeof state.sessions)[string],
      },
    }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(checkoutCommitsQueryKey("srv-1", "/repo"), {
      baseRef: "origin/main",
      commits: [
        {
          sha: "abc1234",
          shortSha: "abc1234",
          subject: "Initial commit",
          authorName: "Test",
          authorEmail: "test@example.com",
          authoredAt: "2026-01-01T00:00:00Z",
          isOnBase: false,
          files: [
            {
              path: "src/app.ts",
              oldPath: null,
              status: "modified",
              additions: 1,
              deletions: 1,
            },
          ],
        },
      ],
    });
    queryClient.setQueryData(
      checkoutCommitFileDiffQueryKey("srv-1", "/repo", "abc1234", "src/app.ts"),
      {
        requestId: "commit-file-1",
        cwd: "/repo",
        sha: "abc1234",
        path: "src/app.ts",
        file: SAMPLE_FILE,
        error: null,
      },
    );

    const CommitDiffPanel = commitDiffPanelRegistration.component;

    function Host({ active }: { active: boolean }) {
      return (
        <TestProviders queryClient={queryClient}>
          <PaneProvider {...COMMIT_PANE}>
            <PaneFocusProvider value={FOCUSED_PANE}>
              <RetainedPanel active={active}>
                <CommitDiffPanel />
              </RetainedPanel>
            </PaneFocusProvider>
          </PaneProvider>
        </TestProviders>
      );
    }

    act(() => root?.render(<Host active />));
    await expect
      .poll(() => container?.querySelector('[data-testid="git-diff-canvas-root"]') !== null)
      .toBe(true);

    await act(async () => {
      root?.render(<Host active={false} />);
    });
    expect(container?.querySelector('[data-testid="git-diff-canvas-root"]')).toBeNull();

    await act(async () => {
      root?.render(<Host active />);
    });
    await expect
      .poll(() => container?.querySelector('[data-testid="git-diff-canvas-root"]') !== null)
      .toBe(true);
  });

  it("preserves vertical (including bottom inset), horizontal, and consumed focusPath across unmount/remount", async () => {
    const queryClient = seedWorkingDiffQueryClient([TALL_SAMPLE_FILE, SECOND_FILE]);
    let latestState: ChangesState = {
      ...defaultChangesState,
      collapsedFilePaths: ["src/second.ts"],
    };

    function Host({ active, collapsed }: { active: boolean; collapsed: string[] }) {
      const [changesState, setChangesState] = useState<ChangesState>(() => ({
        ...defaultChangesState,
        collapsedFilePaths: collapsed,
      }));
      latestState = changesState;
      return (
        <TestProviders queryClient={queryClient} withBottomClearance>
          <RetainedPanel active={active}>
            <ChangesSurface
              workspace={TEST_WORKSPACE}
              tabId={changesTabId}
              cwd="/repo"
              presentation="diff"
              focusPath="src/second.ts"
              focusRequestId={42}
              state={changesState}
              onStateChange={setChangesState}
            />
          </RetainedPanel>
        </TestProviders>
      );
    }

    act(() => root?.render(<Host active collapsed={["src/second.ts"]} />));
    await expect
      .poll(() => container?.querySelector('[data-testid="diff-file-1"]') !== null)
      .toBe(true);
    // Consuming focusPath expands the previously collapsed focused file once.
    await expect.poll(() => latestState.collapsedFilePaths).toEqual([]);

    // Expand via focusPath, collapse the file via header click, then scroll vertically to bottom
    // inset clearance and horizontally inside the wide file.
    await expect
      .poll(() => container?.querySelector('[data-testid="diff-file-1-toggle"]') !== null)
      .toBe(true);
    await page.getByTestId("diff-file-1-toggle").click({ position: { x: 40, y: 14 } });
    await expect.poll(() => latestState.collapsedFilePaths).toEqual(["src/second.ts"]);

    const scroller = container?.querySelector<HTMLDivElement>('[data-testid="git-diff-scroll"]');
    expect(scroller).not.toBeNull();
    await expect
      .poll(() => (scroller?.scrollHeight ?? 0) > (scroller?.clientHeight ?? 0))
      .toBe(true);
    const maxBottomScroll = scroller!.scrollHeight - scroller!.clientHeight;
    expect(maxBottomScroll).toBeGreaterThan(80);
    act(() => {
      scroller!.scrollTop = maxBottomScroll;
      scroller!.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => scroller?.scrollTop ?? 0).toBe(maxBottomScroll);

    const hScroller = container?.querySelector<HTMLDivElement>(
      '[data-testid="diff-file-0-horizontal-scroll"]',
    );
    expect(hScroller).not.toBeNull();
    await expect
      .poll(() => (hScroller?.scrollWidth ?? 0) > (hScroller?.clientWidth ?? 0))
      .toBe(true);
    act(() => {
      hScroller!.scrollLeft = 140;
      hScroller!.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => hScroller?.scrollLeft ?? 0).toBe(140);

    // Switch away (unmounts DiffDocument), then return.
    await act(async () => {
      root?.render(<Host active={false} collapsed={latestState.collapsedFilePaths} />);
    });
    expect(container?.querySelector('[data-testid="git-diff-canvas-root"]')).toBeNull();

    await act(async () => {
      root?.render(<Host active collapsed={latestState.collapsedFilePaths} />);
    });
    await expect
      .poll(() => container?.querySelector('[data-testid="diff-file-1"]') !== null)
      .toBe(true);
    const restoredScroller = container?.querySelector<HTMLDivElement>(
      '[data-testid="git-diff-scroll"]',
    );
    await expect.poll(() => restoredScroller?.scrollTop ?? 0).toBe(maxBottomScroll);
    const restoredHScroller = container?.querySelector<HTMLDivElement>(
      '[data-testid="diff-file-0-horizontal-scroll"]',
    );
    await expect.poll(() => restoredHScroller?.scrollLeft ?? 0).toBe(140);
    // Consumed focusPath must not re-expand src/second.ts on remount.
    expect(latestState.collapsedFilePaths).toEqual(["src/second.ts"]);
  });

  it("starts a review comment on touch tap without emitting a trailing click onto overlays", async () => {
    await page.viewport(390, 844);
    if (!container || !root) {
      throw new Error("Expected beforeEach container and root");
    }
    container.style.cssText = "position: fixed; inset: 0; display: flex; flex-direction: column;";

    const queryClient = seedWorkingDiffQueryClient([TALL_SAMPLE_FILE]);
    const touchLog = createTouchOverlayLog();

    act(() => root?.render(<TouchReviewOverlayHarness queryClient={queryClient} log={touchLog} />));
    await expect
      .poll(() => container?.querySelector('[data-testid="diff-file-0-body"]') !== null)
      .toBe(true);

    const body = container.querySelector('[data-testid="diff-file-0-body"]');
    const canvas = container.querySelector('[data-testid="git-diff-canvas"]');
    if (!(body instanceof HTMLElement) || !(canvas instanceof HTMLElement)) {
      throw new Error("Expected rendered diff body and canvas");
    }
    const bounds = body.getBoundingClientRect();
    const fontSize = Number.parseFloat(getComputedStyle(canvas).fontSize);
    const tapX = bounds.left + 120;
    const tapY = bounds.top + Math.round(fontSize * 1.5) * 3.5;
    const frame = window.frameElement?.getBoundingClientRect();
    const scale = frame ? frame.width / window.innerWidth : 1;
    const pageX = (frame?.left ?? 0) + tapX * scale;
    const pageY = (frame?.top ?? 0) + tapY * scale;

    let documentClicks = 0;
    const onDocumentClick = () => {
      documentClicks += 1;
    };
    document.addEventListener("click", onDocumentClick, { capture: true });

    const session = cdp();
    try {
      await session.send("Emulation.setTouchEmulationEnabled", {
        enabled: true,
        maxTouchPoints: 1,
      });
      // Tapping an added line starts a review comment without emitting a ghost click onto the overlay.
      await session.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: pageX, y: pageY }],
      });
      await session.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await expect
        .poll(() => document.querySelector('[data-testid="mounted-review-overlay"]') !== null)
        .toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 120));
    } finally {
      document.removeEventListener("click", onDocumentClick, { capture: true });
      await session.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    }

    expect(touchLog.startedKeys).toHaveLength(1);
    expect(documentClicks).toBe(0);
    expect(touchLog.overlayClicks).toBe(0);
  });
});

describe("ChangesSurface worktree path translation", () => {
  function seedWorktreeSession(duplicateFileEntry: ReturnType<typeof vi.fn>) {
    useSessionStore.setState((state) => ({
      ...state,
      sessions: {
        ...state.sessions,
        "srv-1": {
          serverInfo: {
            features: {
              fsEntryDuplicate: true,
            },
          },
          client: {
            duplicateFileEntry,
          },
          workspaces: new Map(),
        } as unknown as (typeof state.sessions)[string],
      },
    }));
  }

  function seedSurfaceQueries(input: {
    cwd: string;
    repoRoot: string;
    worktreeRelativeCwd: string | null;
    files: ParsedDiffFile[];
  }) {
    selectWorkingDiffComparison({
      serverId: "srv-1",
      workspaceId: "ws-1",
      cwd: input.cwd,
      comparison: "uncommitted",
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(checkoutStatusQueryKey("srv-1", input.cwd), {
      requestId: "status-1",
      cwd: input.cwd,
      isGit: true,
      hasRemote: false,
      repoRoot: input.repoRoot,
      worktreeRelativeCwd: input.worktreeRelativeCwd,
      currentBranch: "main",
      baseRef: "origin/main",
      comparisonBaseRef: "origin/main",
      remoteUrl: null,
      error: null,
    });
    queryClient.setQueryData(
      checkoutDiffQueryKey("srv-1", input.cwd, "uncommitted", undefined, false),
      {
        requestId: "diff-1",
        cwd: input.cwd,
        files: input.files,
        error: null,
      },
    );
    return queryClient;
  }

  function dragRowToDropZone(row: Element, dropTarget: Element, pointerId: number): void {
    dragElementTo(row, elementCenter(dropTarget), pointerId);
  }

  function createRecorderCallbacks() {
    const openedFiles: string[] = [];
    const addedToChat: string[] = [];
    const draggedFiles: WorkspaceFileDragPayload[] = [];
    const onOpenFile = vi.fn((target: string) => {
      openedFiles.push(target);
    });
    const onAddToChat = vi.fn((target: string) => {
      addedToChat.push(target);
    });
    const onDropFile = vi.fn((ctx: DropContext<WorkspaceFileDragPayload>) => {
      draggedFiles.push(ctx.payload);
    });
    return { openedFiles, addedToChat, draggedFiles, onOpenFile, onAddToChat, onDropFile };
  }

  function renderChangesSurfaceTree(input: {
    queryClient: QueryClient;
    cwd: string;
    onOpenFile: (target: string) => void;
    onAddToChat: (target: string) => void;
    onDropFile: (ctx: DropContext<WorkspaceFileDragPayload>) => void;
  }) {
    act(() =>
      root?.render(
        <TestProviders queryClient={input.queryClient}>
          <div style={TREE_DROP_ROW_STYLE}>
            <div style={TREE_DROP_PANE_STYLE}>
              <ChangesSurface
                workspace={TEST_WORKSPACE}
                tabId={changesTabId}
                cwd={input.cwd}
                presentation="tree"
                onOpenFile={input.onOpenFile}
                onAddToChat={input.onAddToChat}
              />
            </div>
            <DropZone
              id="test-workspace-file-drop"
              accepts={ACCEPTS_WORKSPACE_FILE}
              onDrop={input.onDropFile}
              style={TREE_DROP_ZONE_STYLE}
              testID="test-workspace-file-drop"
            >
              {null}
            </DropZone>
          </div>
        </TestProviders>,
      ),
    );
  }

  it("translates file, folder, and drag targets for a monorepo subdirectory workspace", async () => {
    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);
    const duplicateFileEntry = vi.fn(async () => ({ success: true }));
    seedWorktreeSession(duplicateFileEntry);

    const cwd = "/symlink/repo/packages/app";
    const repoRoot = "/real/repo";
    const insideFile: ParsedDiffFile = {
      ...SAMPLE_FILE,
      path: "packages/app/src/app.ts",
    };
    const outsideFile: ParsedDiffFile = {
      ...SAMPLE_FILE,
      path: "README.md",
    };
    const queryClient = seedSurfaceQueries({
      cwd,
      repoRoot,
      worktreeRelativeCwd: "packages/app",
      files: [insideFile, outsideFile],
    });
    const { openedFiles, addedToChat, draggedFiles, onOpenFile, onAddToChat, onDropFile } =
      createRecorderCallbacks();

    renderChangesSurfaceTree({ queryClient, cwd, onOpenFile, onAddToChat, onDropFile });

    await expect
      .poll(() => container?.querySelector('[data-testid="diff-tree-file-0"]') !== null)
      .toBe(true);

    const dropTarget = container!.querySelector('[data-testid="test-workspace-file-drop"]')!;
    const insideDragNode = container!.querySelector(
      '[data-testid="diff-tree-file-0-header-content"]',
    )!;
    const outsideDragNode = container!.querySelector(
      '[data-testid="diff-tree-file-1-header-content"]',
    )!;

    dragRowToDropZone(insideDragNode, dropTarget, 1);
    dragRowToDropZone(outsideDragNode, dropTarget, 2);

    expect(draggedFiles.map((entry) => entry.path)).toEqual(["src/app.ts", "/real/repo/README.md"]);

    await page.getByTestId("diff-tree-file-0-toggle").click({ button: "right" });
    await page.getByTestId("diff-tree-file-0-open-file").click();
    await page.getByTestId("diff-tree-file-0-toggle").click({ button: "right" });
    await page.getByTestId("diff-tree-file-0-add-to-chat").click();

    await page.getByTestId("diff-tree-file-1-toggle").click({ button: "right" });
    await page.getByTestId("diff-tree-file-1-open-file").click();
    await page.getByTestId("diff-tree-file-1-toggle").click({ button: "right" });
    await page.getByTestId("diff-tree-file-1-add-to-chat").click();

    await page.getByTestId("diff-folder-packages/app/src-toggle").click({ button: "right" });
    await page.getByTestId("diff-folder-packages/app/src-duplicate").click();

    expect(openedFiles).toEqual(["src/app.ts", "/real/repo/README.md"]);
    expect(addedToChat).toEqual(["src/app.ts", "/real/repo/README.md"]);
    expect(duplicateFileEntry).toHaveBeenCalledWith({
      cwd: "/real/repo",
      path: "packages/app/src",
    });
  });

  it("keeps relative file and drag targets when the repo root is opened through a symlink", async () => {
    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);
    seedWorktreeSession(vi.fn(async () => ({ success: true })));

    const cwd = "/symlink/repo";
    const repoRoot = "/real/repo";
    const noteFile: ParsedDiffFile = {
      ...SAMPLE_FILE,
      path: "note.txt",
    };
    const queryClient = seedSurfaceQueries({
      cwd,
      repoRoot,
      worktreeRelativeCwd: "",
      files: [noteFile],
    });
    const { openedFiles, addedToChat, draggedFiles, onOpenFile, onAddToChat, onDropFile } =
      createRecorderCallbacks();

    renderChangesSurfaceTree({ queryClient, cwd, onOpenFile, onAddToChat, onDropFile });

    await expect
      .poll(() => container?.querySelector('[data-testid="diff-tree-file-0"]') !== null)
      .toBe(true);

    const dropTarget = container!.querySelector('[data-testid="test-workspace-file-drop"]')!;
    const dragNode = container!.querySelector('[data-testid="diff-tree-file-0-header-content"]')!;
    dragRowToDropZone(dragNode, dropTarget, 3);
    expect(draggedFiles.map((entry) => entry.path)).toEqual(["note.txt"]);

    await page.getByTestId("diff-tree-file-0-toggle").click({ button: "right" });
    await page.getByTestId("diff-tree-file-0-open-file").click();
    await page.getByTestId("diff-tree-file-0-toggle").click({ button: "right" });
    await page.getByTestId("diff-tree-file-0-add-to-chat").click();

    expect(openedFiles).toEqual(["note.txt"]);
    expect(addedToChat).toEqual(["note.txt"]);
  });
});
const WRAPPED_REVIEW_FILE: ParsedDiffFile = {
  ...SAMPLE_FILE,
  path: "src/wrapped.ts",
  additions: 80,
  deletions: 0,
  hunks: [
    {
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 81,
      lines: [
        { type: "header", content: "@@ -1,1 +1,81 @@" },
        { type: "context", content: "export const start = 0;" },
        { type: "add", content: `export const wrapped = "${"w".repeat(12000)}";` },
        ...Array.from({ length: 80 }, (_, idx) => ({
          type: "add" as const,
          content: `export const row_${idx} = ${idx};`,
        })),
      ],
    },
  ],
};

const REVIEW_BOTTOM_HOVER_OFFSETS = [20, 26, 32, 14, 38, 44, 8];
const REVIEW_EXISTING_COMMENTS = 4;
const REVIEW_LAST_LINE_NUMBER = 91;
const REVIEW_FALLBACK_SCROLL_UP = 100;
const REVIEW_EDITOR_THREAD_HEIGHT =
  INLINE_REVIEW_EDITOR_HEIGHT + INLINE_REVIEW_VERTICAL_PADDING * 2;

function renderReviewChangesSurface(queryClient: QueryClient) {
  function Host() {
    const [changesState, setChangesState] = useState<ChangesState>(() => defaultChangesState);
    return (
      <TestProviders queryClient={queryClient}>
        <ChangesSurface
          workspace={TEST_WORKSPACE}
          cwd="/repo"
          presentation="diff"
          state={changesState}
          onStateChange={setChangesState}
        />
      </TestProviders>
    );
  }
  act(() => root?.render(<Host />));
}

async function waitForReviewScroller() {
  await expect
    .poll(() => container?.querySelector('[data-testid="git-diff-scroll"]') !== null)
    .toBe(true);
  const scroller = container!.querySelector<HTMLDivElement>('[data-testid="git-diff-scroll"]')!;
  await expect.poll(() => scroller.scrollHeight > scroller.clientHeight).toBe(true);
  return scroller;
}

function scrollReviewDiff(scroller: HTMLDivElement, scrollTop: number) {
  act(() => {
    scroller.scrollTop = scrollTop;
    scroller.dispatchEvent(new Event("scroll"));
  });
}

function reviewLineHeight(canvas: HTMLCanvasElement) {
  return Math.round(Number.parseFloat(getComputedStyle(canvas).fontSize) * 1.5);
}

function clickedLineTop(addBounds: DOMRect, lineHeight: number) {
  return addBounds.top - (lineHeight - addBounds.height) / 2;
}

function toPagePoint(x: number, y: number) {
  const frame = window.frameElement?.getBoundingClientRect();
  const scale = frame ? frame.width / window.innerWidth : 1;
  return { x: (frame?.left ?? 0) + x * scale, y: (frame?.top ?? 0) + y * scale };
}

function afterPaint() {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

async function dispatchReviewMouse(
  type: "mouseMoved" | "mousePressed" | "mouseReleased",
  point: { x: number; y: number },
  buttons: number,
) {
  const press = type === "mouseMoved" ? {} : { button: "left" as const, buttons, clickCount: 1 };
  await cdp().send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, ...press });
}

async function hoverReviewLine(scroller: HTMLDivElement, hoverYs: number[]) {
  const bounds = scroller.getBoundingClientRect();
  for (const y of hoverYs) {
    await dispatchReviewMouse("mouseMoved", toPagePoint(bounds.left + 120, y), 0);
    await new Promise((resolve) => setTimeout(resolve, 120));
    const button = container?.querySelector<HTMLElement>(
      '[role="button"][aria-label="Add review comment"]',
    );
    if (button) return button.getBoundingClientRect();
  }
  throw new Error("Add review comment affordance did not appear");
}

async function openReviewEditor(scroller: HTMLDivElement, hoverYs: number[]) {
  const addBounds = await hoverReviewLine(scroller, hoverYs);
  const point = toPagePoint(
    addBounds.left + addBounds.width / 2,
    addBounds.top + addBounds.height / 2,
  );
  await dispatchReviewMouse("mouseMoved", point, 0);
  await dispatchReviewMouse("mousePressed", point, 1);
  await dispatchReviewMouse("mouseReleased", point, 0);
  const editorInput = page.getByTestId("inline-review-editor-input");
  await expect.element(editorInput).toBeVisible();
  await afterPaint();
  return { addBounds, editorInput: editorInput.query() as HTMLTextAreaElement };
}

async function openReviewEditorAtBottom() {
  renderReviewChangesSurface(seedWorkingDiffQueryClient([SCROLLABLE_REVIEW_FILE]));
  const scroller = await waitForReviewScroller();
  scrollReviewDiff(scroller, scroller.scrollHeight - scroller.clientHeight);
  const beforeScrollTop = scroller.scrollTop;
  expect(beforeScrollTop).toBeGreaterThan(0);
  const canvas = container!.querySelector<HTMLCanvasElement>('[data-testid="git-diff-canvas"]')!;
  const beforeCanvasTop = canvas.getBoundingClientRect().top;
  const lineHeight = reviewLineHeight(canvas);
  const bottom = scroller.getBoundingClientRect().bottom;
  const opened = await openReviewEditor(
    scroller,
    REVIEW_BOTTOM_HOVER_OFFSETS.map((offset) => bottom - offset),
  );
  return { scroller, canvas, beforeScrollTop, beforeCanvasTop, lineHeight, ...opened };
}

function expectReviewPlacement(input: {
  scroller: HTMLDivElement;
  addBounds: DOMRect;
  lineHeight: number;
  scrollDelta: number;
  placement: "above" | "below";
}) {
  const scrollerBox = input.scroller.getBoundingClientRect();
  const lineTop = clickedLineTop(input.addBounds, input.lineHeight) - input.scrollDelta;
  const lineBottom = lineTop + input.lineHeight;
  expect(lineTop, "clicked line top").toBeGreaterThanOrEqual(scrollerBox.top - 1);
  expect(lineBottom, "clicked line bottom").toBeLessThanOrEqual(scrollerBox.bottom + 1);
  for (const testId of [
    "inline-review-editor",
    "inline-review-editor-save",
    "inline-review-editor-cancel",
  ]) {
    const rect = page.getByTestId(testId).query()!.getBoundingClientRect();
    expect(rect.top, `${testId} top`).toBeGreaterThanOrEqual(scrollerBox.top - 1);
    expect(rect.bottom, `${testId} bottom`).toBeLessThanOrEqual(scrollerBox.bottom + 1);
    expect(rect.left, `${testId} left`).toBeGreaterThanOrEqual(scrollerBox.left - 1);
    expect(rect.right, `${testId} right`).toBeLessThanOrEqual(scrollerBox.right + 1);
  }
  const threadRect = container!
    .querySelector<HTMLElement>('[data-diff-review="true"]')!
    .getBoundingClientRect();
  const editorRect = page.getByTestId("inline-review-editor").query()!.getBoundingClientRect();
  if (input.placement === "above") {
    expect(threadRect.bottom, "thread bottom").toBeLessThanOrEqual(lineTop + 1);
    expect(Math.abs(threadRect.bottom - lineTop), "thread abuts line").toBeLessThanOrEqual(1);
    expect(editorRect.bottom, "editor bottom").toBeLessThanOrEqual(lineTop + 1);
    return;
  }
  expect(threadRect.top, "thread top").toBeGreaterThanOrEqual(lineBottom - 1);
  expect(editorRect.top, "editor top").toBeGreaterThanOrEqual(lineBottom - 1);
  expect(Math.abs(threadRect.bottom - scrollerBox.bottom), "thread revealed").toBeLessThanOrEqual(
    1,
  );
}

describe("inline review comment placement", () => {
  it("keeps the clicked diff line in place and shows the editor above it", async () => {
    await page.viewport(1280, 900);
    const opened = await openReviewEditorAtBottom();
    const { scroller, canvas, beforeScrollTop, beforeCanvasTop, lineHeight, addBounds } = opened;
    expect(document.activeElement).toBe(opened.editorInput);
    expect(Math.abs(scroller.scrollTop - beforeScrollTop), "scroll shift").toBeLessThanOrEqual(1);
    const canvasTop = canvas.getBoundingClientRect().top;
    expect(Math.abs(canvasTop - beforeCanvasTop), "code shift").toBeLessThanOrEqual(1);
    expectReviewPlacement({
      scroller,
      addBounds,
      lineHeight,
      scrollDelta: scroller.scrollTop - beforeScrollTop,
      placement: "above",
    });
  });

  it("keeps the editor above the line after scrolling, typing and hovering", async () => {
    await page.viewport(1280, 900);
    const { scroller, beforeScrollTop, lineHeight, addBounds, editorInput } =
      await openReviewEditorAtBottom();
    const thread = container!.querySelector<HTMLElement>('[data-diff-review="true"]')!;
    const placedTop = thread.getBoundingClientRect().top;
    // Scroll to the bottom: the editor would fit below the line if placement were decided again.
    scrollReviewDiff(scroller, scroller.scrollHeight - scroller.clientHeight);
    await afterPaint();
    const scrolled = scroller.scrollTop - beforeScrollTop;
    await cdp().send("Input.insertText", { text: "x" });
    const scrollerBox = scroller.getBoundingClientRect();
    await dispatchReviewMouse(
      "mouseMoved",
      toPagePoint(scrollerBox.left + 120, scrollerBox.top + 120),
      0,
    );
    await afterPaint();

    expect(editorInput.value, "typed character").toContain("x");
    const lineTop = clickedLineTop(addBounds, lineHeight) - scrolled;
    const threadRect = thread.getBoundingClientRect();
    expect(lineTop, "clicked line visible").toBeGreaterThanOrEqual(scrollerBox.top - 1);
    expect(Math.abs(threadRect.bottom - lineTop), "editor stays above").toBeLessThanOrEqual(1);
    expect(Math.abs(threadRect.top - (placedTop - scrolled)), "editor fixed").toBeLessThanOrEqual(
      1,
    );
    expect(
      lineTop + lineHeight + REVIEW_EDITOR_THREAD_HEIGHT,
      "fits below now",
    ).toBeLessThanOrEqual(scrollerBox.bottom);
  });

  it("scrolls just enough when the thread does not fit above the clicked line", async () => {
    await page.viewport(1280, 900);
    const queryClient = seedWorkingDiffQueryClient([SCROLLABLE_REVIEW_FILE]);
    const reviewDraftKey = buildReviewDraftKey({
      serverId: "srv-1",
      workspaceId: "ws-1",
      cwd: "/repo",
      mode: "uncommitted",
      baseRef: "origin/main",
      ignoreWhitespace: false,
    });
    for (let index = 0; index < REVIEW_EXISTING_COMMENTS; index += 1) {
      addReviewDraftComment({
        key: reviewDraftKey,
        comment: {
          filePath: "src/long.ts",
          side: "new",
          lineNumber: REVIEW_LAST_LINE_NUMBER,
          body: `Existing comment ${index + 1}`,
        },
      });
    }
    renderReviewChangesSurface(queryClient);
    const scroller = await waitForReviewScroller();
    const bottomScroll = scroller.scrollHeight - scroller.clientHeight;
    scrollReviewDiff(scroller, bottomScroll - REVIEW_FALLBACK_SCROLL_UP);
    const canvas = container!.querySelector<HTMLCanvasElement>('[data-testid="git-diff-canvas"]')!;
    const lineHeight = reviewLineHeight(canvas);
    const scrollerBox = scroller.getBoundingClientRect();
    const beforeScrollTop = scroller.scrollTop;
    const existingThread = container!
      .querySelector<HTMLElement>('[data-diff-review="true"]')!
      .getBoundingClientRect();
    const threadHeight = existingThread.height + INLINE_REVIEW_EDITOR_HEIGHT + INLINE_REVIEW_GAP;
    // The commented line sits directly above its existing comment thread.
    const lineCenterY = existingThread.top - lineHeight / 2;
    const { addBounds, editorInput } = await openReviewEditor(
      scroller,
      [0, 5, -5].map((offset) => lineCenterY + offset),
    );

    const lineTop = clickedLineTop(addBounds, lineHeight);
    expect(lineTop - scrollerBox.top, "no room above").toBeLessThan(threadHeight);
    expect(lineTop + lineHeight + threadHeight, "overflows below").toBeGreaterThan(
      scrollerBox.bottom,
    );
    const scrollDelta = scroller.scrollTop - beforeScrollTop;
    expect(document.activeElement).toBe(editorInput);
    expectReviewPlacement({ scroller, addBounds, lineHeight, scrollDelta, placement: "below" });
    expect(scrollDelta, "supplemental scroll").toBeGreaterThan(0);
  });

  it("keeps the draft and hides the add affordance inside a flipped review thread", async () => {
    await page.viewport(1280, 900);
    const opened = await openReviewEditorAtBottom();
    const thread = container!.querySelector<HTMLElement>('[data-diff-review="true"]')!;
    await cdp().send("Input.insertText", { text: "keep this draft" });
    const threadBox = thread.getBoundingClientRect();
    await dispatchReviewMouse(
      "mouseMoved",
      toPagePoint(threadBox.left + 120, threadBox.top + 24),
      0,
    );
    await afterPaint();
    const affordance = container!.querySelector<HTMLElement>(
      '[role="button"][aria-label="Add review comment"]',
    );
    const affordanceCount = container!.querySelectorAll(
      '[role="button"][aria-label="Add review comment"]',
    ).length;
    if (affordance) {
      const box = affordance.getBoundingClientRect();
      const point = toPagePoint(box.left + box.width / 2, box.top + box.height / 2);
      await dispatchReviewMouse("mouseMoved", point, 0);
      await dispatchReviewMouse("mousePressed", point, 1);
      await dispatchReviewMouse("mouseReleased", point, 0);
      await afterPaint();
    }
    const currentInput = page
      .getByTestId("inline-review-editor-input")
      .query() as HTMLTextAreaElement | null;
    expect(affordanceCount, "add affordance over a flipped review thread").toBe(0);
    expect(currentInput?.value ?? "", "draft preserved").toBe("keep this draft");

    // Hovering a real diff line still offers the add-comment affordance.
    const scrollerBox = opened.scroller.getBoundingClientRect();
    const scrollDelta = opened.scroller.scrollTop - opened.beforeScrollTop;
    const lineCenter = clickedLineTop(opened.addBounds, opened.lineHeight) + opened.lineHeight / 2;
    await dispatchReviewMouse(
      "mouseMoved",
      toPagePoint(scrollerBox.left + 120, lineCenter - scrollDelta),
      0,
    );
    await afterPaint();
    expect(
      container!.querySelector('[role="button"][aria-label="Add review comment"]'),
      "affordance over a diff line",
    ).not.toBeNull();
  });

  it("reveals the editor when a wrapped line is taller than the diff viewport", async () => {
    await page.viewport(1280, 900);
    const queryClient = seedWorkingDiffQueryClient([WRAPPED_REVIEW_FILE]);
    queryClient.setQueryData(CHANGES_PREFERENCES_QUERY_KEY, {
      ...DEFAULT_CHANGES_PREFERENCES,
      wrapLines: true,
    });
    renderReviewChangesSurface(queryClient);
    const scroller = await waitForReviewScroller();
    const scrollerBox = scroller.getBoundingClientRect();
    const beforeScrollTop = scroller.scrollTop;
    const canvas = container!.querySelector<HTMLCanvasElement>('[data-testid="git-diff-canvas"]')!;
    const lineHeight = reviewLineHeight(canvas);
    const { addBounds, editorInput } = await openReviewEditor(
      scroller,
      [120, 100, 140, 160].map((offset) => scrollerBox.top + offset),
    );
    const scrollDelta = scroller.scrollTop - beforeScrollTop;
    const rowTop = clickedLineTop(addBounds, lineHeight);
    const thread = container!.querySelector<HTMLElement>('[data-diff-review="true"]')!;
    const threadRect = thread.getBoundingClientRect();
    const textHeight = threadRect.top + scrollDelta - rowTop;
    expect(document.activeElement).toBe(editorInput);
    expect(textHeight + threadRect.height, "line and thread overflow the viewport").toBeGreaterThan(
      scrollerBox.height,
    );
    for (const testId of [
      "inline-review-editor",
      "inline-review-editor-save",
      "inline-review-editor-cancel",
    ]) {
      const rect = page.getByTestId(testId).query()!.getBoundingClientRect();
      expect(rect.top, `${testId} top`).toBeGreaterThanOrEqual(scrollerBox.top - 1);
      expect(rect.bottom, `${testId} bottom`).toBeLessThanOrEqual(scrollerBox.bottom + 1);
      expect(rect.left, `${testId} left`).toBeGreaterThanOrEqual(scrollerBox.left - 1);
      expect(rect.right, `${testId} right`).toBeLessThanOrEqual(scrollerBox.right + 1);
    }
    expect(threadRect.bottom, "thread bottom").toBeLessThanOrEqual(scrollerBox.bottom + 1);
    expect(Math.abs(threadRect.bottom - scrollerBox.bottom), "thread revealed").toBeLessThanOrEqual(
      1,
    );
    expect(threadRect.top, "thread top").toBeGreaterThanOrEqual(scrollerBox.top - 1);
    expect(threadRect.top, "clicked line stays partly visible").toBeGreaterThan(
      scrollerBox.top + lineHeight,
    );
  });
});
