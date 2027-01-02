import React, { act, Profiler } from "react";
import type { Root } from "react-dom/client";
import { createRegistriesRoot } from "@/core-actions/testing";
import { within } from "@testing-library/dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { i18n } from "@/i18n/i18next";
import { ToastApiProvider } from "@/contexts/toast-context";
import type { ToastApi } from "@/components/toast-host";
import type { PrPaneActivity, PrPaneCheck, PrPaneData } from "./data";
import { PullRequestPane } from "./pane";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const PANE_HEIGHT = 600;

const silentToasts: ToastApi = {
  show: () => () => {},
  copied: () => {},
  error: () => {},
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function successfulChecks(count: number): PrPaneCheck[] {
  return Array.from({ length: count }, (_, index) => ({
    provider: "github",
    name: `check-${index + 1}`,
    status: "success",
    url: `https://example.test/checks/${index + 1}`,
  }));
}

function pullRequest(checks: PrPaneCheck[]): PrPaneData {
  return {
    provider: { id: "github", label: "GitHub" },
    forge: "github",
    number: 42,
    repoOwner: "acme",
    repoName: "widgets",
    title: "Ship the widget",
    state: "open",
    conflictsWith: null,
    url: "https://example.test/pull/42",
    reviewDecision: "pending",
    awaitingReviewers: [],
    checks,
    activity: [],
  };
}

/** A phone's home indicator: the pane clears it with bottom padding. */
const HOME_INDICATOR_INSETS = { top: 0, right: 0, bottom: 34, left: 0 };

const NO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

function renderPane(
  data: PrPaneData,
  insets = NO_INSETS,
  onRender?: React.ProfilerOnRenderCallback,
) {
  const tree = (
    <SafeAreaInsetsContext.Provider value={insets}>
      <ToastApiProvider api={silentToasts}>
        <PullRequestPane serverId="server-1" cwd="/repo" data={data} activityLoading={false} />
      </ToastApiProvider>
    </SafeAreaInsetsContext.Provider>
  );
  act(() =>
    root?.render(
      onRender ? (
        <Profiler id="pr-pane-split" onRender={onRender}>
          {tree}
        </Profiler>
      ) : (
        tree
      ),
    ),
  );
}

function mountPane(
  data: PrPaneData,
  insets = NO_INSETS,
  onRender?: React.ProfilerOnRenderCallback,
) {
  container = document.createElement("div");
  container.style.height = `${PANE_HEIGHT}px`;
  container.style.width = "600px";
  container.style.display = "flex";
  container.style.flexDirection = "column";
  document.body.appendChild(container);
  root = createRegistriesRoot(container);
  renderPane(data, insets, onRender);
  const pane = container.querySelector<HTMLElement>('[data-testid="pr-pane"]');
  if (!pane) throw new Error("The pull request pane did not render");
  return pane;
}

/** The pressable row holding the Activity title. */
function activityHeader(pane: HTMLElement): HTMLElement {
  const title = within(pane).getByText(i18n.t("workspace.git.pr.sections.activity"));
  const header = title.closest<HTMLElement>("[tabindex]");
  if (!header) throw new Error("The Activity title is not inside a pressable header");
  return header;
}

function checksRegionBottom(): number {
  return separator().getBoundingClientRect().top;
}

function separator(): HTMLElement {
  const element = document.querySelector<HTMLElement>(
    '[data-testid="pr-pane-split-handle-separator"]',
  );
  if (!element) throw new Error("The pull request pane separator did not render");
  return element;
}

/** Whether a user sees the element: no scroll container clips it out of view. */
function isOnScreen(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.left + 8, rect.top + rect.height / 2);
  return hit !== null && element.contains(hit);
}

/** React Native Web reports layout from a ResizeObserver, a frame or two after mounting. */
async function settleLayout() {
  for (let frame = 0; frame < 2; frame++) {
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  }
}

/** Drags the separator through each offset from where it starts, releasing at the last one. */
function dragSeparator(...deltasY: number[]) {
  const separatorElement = separator();
  const rect = separatorElement.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const startY = rect.top + rect.height / 2;
  const pointer = { pointerId: 1, bubbles: true, cancelable: true, clientX: x, button: 0 };
  act(() => {
    separatorElement.dispatchEvent(
      new PointerEvent("pointerdown", { ...pointer, clientY: startY }),
    );
  });
  for (const deltaY of deltasY) {
    act(() => {
      window.dispatchEvent(
        new PointerEvent("pointermove", { ...pointer, clientY: startY + deltaY }),
      );
    });
  }
  const endY = startY + (deltasY.at(-1) ?? 0);
  act(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientY: endY }));
  });
}

describe("pull request pane layout", () => {
  it("docks a collapsed Activity section to the bottom and gives the checks the pane", async () => {
    const pane = mountPane(pullRequest(successfulChecks(10)));

    act(() => activityHeader(pane).click());

    await expect
      .poll(() => Math.round(activityHeader(pane).getBoundingClientRect().bottom))
      .toBe(Math.round(pane.getBoundingClientRect().bottom));
    const rows = within(pane).getAllByTestId("pr-pane-check-row");
    expect(rows).toHaveLength(10);
    expect(rows.every(isOnScreen)).toBe(true);
  });

  it("keeps keyboard focus on the Activity header while it collapses and expands", () => {
    const pane = mountPane(pullRequest(successfulChecks(3)));
    const header = activityHeader(pane);
    act(() => header.focus());

    act(() => header.click());
    expect(document.activeElement).toBe(header);
    act(() => header.click());
    expect(document.activeElement).toBe(header);
  });

  it("exposes whether Activity is expanded to assistive technology", () => {
    const pane = mountPane(pullRequest(successfulChecks(3)));
    expect(activityHeader(pane).getAttribute("aria-expanded")).toBe("true");

    act(() => activityHeader(pane).click());

    expect(activityHeader(pane).getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the Activity header inside the pane when a dragged pane gets short", async () => {
    const pane = mountPane(pullRequest(successfulChecks(30)));
    await settleLayout();
    dragSeparator(PANE_HEIGHT);
    await settleLayout();

    act(() => {
      if (container) container.style.height = "160px";
    });
    await settleLayout();

    await expect
      .poll(() => activityHeader(pane).getBoundingClientRect().bottom)
      .toBeLessThanOrEqual(pane.getBoundingClientRect().bottom);
    expect(isOnScreen(activityHeader(pane))).toBe(true);
  });

  it.each([
    ["5px down", [5]],
    ["400px down", [400]],
    ["up past their end and back down", [-20, 100]],
  ])("gives the checks their earlier share when they grow after a drag %s", async (_name, path) => {
    const pane = mountPane(pullRequest(successfulChecks(2)));
    await settleLayout();
    const drawn = checksRegionBottom();

    dragSeparator(...path);
    await settleLayout();
    expect(checksRegionBottom()).toBeCloseTo(drawn, 0);

    renderPane(pullRequest(successfulChecks(30)));
    await settleLayout();
    const overview = within(pane).getByTestId("pr-pane-overview");
    expect(overview.getBoundingClientRect().height).toBeCloseTo(PANE_HEIGHT / 2, 0);
  });

  it("resizes the checks against Activity by dragging the separator between them", async () => {
    const pane = mountPane(pullRequest(successfulChecks(30)));
    await settleLayout();
    const before = checksRegionBottom();

    dragSeparator(120);

    await expect.poll(() => Math.round(checksRegionBottom() - before)).toBe(120);
    expect(activityHeader(pane).getBoundingClientRect().top).toBeGreaterThan(before + 100);
  });

  it("keeps the separator under the pointer when the pane clears a bottom inset", async () => {
    mountPane(pullRequest(successfulChecks(30)), HOME_INDICATOR_INSETS);
    await settleLayout();
    const before = checksRegionBottom();

    dragSeparator(120);

    await expect.poll(() => Math.round(checksRegionBottom() - before)).toBe(120);
  });

  it("follows a vertical separator drag with zero React commits during moves", async () => {
    const onCommit = vi.fn();
    mountPane(pullRequest(successfulChecks(30)), NO_INSETS, onCommit);
    await settleLayout();
    const before = checksRegionBottom();
    const separatorElement = separator();
    const rect = separatorElement.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;
    const pointer = { pointerId: 1, bubbles: true, cancelable: true, clientX: x, button: 0 };

    act(() => {
      separatorElement.dispatchEvent(
        new PointerEvent("pointerdown", { ...pointer, clientY: startY }),
      );
    });
    onCommit.mockClear();

    for (const deltaY of [20, 40, 60, 80, 100]) {
      act(() => {
        window.dispatchEvent(
          new PointerEvent("pointermove", { ...pointer, clientY: startY + deltaY }),
        );
      });
      await expect.poll(() => Math.round(checksRegionBottom() - before)).toBe(deltaY);
    }
    expect(onCommit).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientY: startY + 100 }));
    });
    await expect.poll(() => Math.round(checksRegionBottom() - before)).toBe(100);
  });

  it("restores the settled share if Activity collapses while the separator is being dragged", async () => {
    const pane = mountPane(pullRequest(successfulChecks(30)));
    await settleLayout();
    const settled = checksRegionBottom();
    const separatorElement = separator();
    const rect = separatorElement.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;
    const pointer = { pointerId: 1, bubbles: true, cancelable: true, clientX: x, button: 0 };

    act(() => {
      separatorElement.dispatchEvent(
        new PointerEvent("pointerdown", { ...pointer, clientY: startY }),
      );
      window.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientY: startY + 120 }));
    });
    await expect.poll(() => Math.round(checksRegionBottom() - settled)).toBe(120);

    // Collapse Activity while pointer is still held (e.g. keyboard toggle), then release and reopen.
    act(() => activityHeader(pane).click());
    act(() => {
      window.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientY: startY + 120 }));
    });
    act(() => activityHeader(pane).click());
    await settleLayout();

    await expect.poll(() => Math.round(checksRegionBottom())).toBe(Math.round(settled));
  });

  it("tracks an upward drag from short overview content and stays aligned after container resize", async () => {
    mountPane(pullRequest(successfulChecks(1)));
    await settleLayout();
    const initialBottom = checksRegionBottom();
    // Short content stops above the 50% default (300px).
    expect(initialBottom).toBeLessThan(PANE_HEIGHT / 2 - 20);

    // Dragging upward by 40px must start from the drawn separator position, not 50%.
    dragSeparator(-40);
    await expect.poll(() => Math.round(checksRegionBottom() - initialBottom)).toBe(-40);

    // Resize container vertically from 600px to 400px, then drag down 30px from the new separator.
    act(() => {
      if (container) container.style.height = "400px";
    });
    await settleLayout();
    const resizedBottom = checksRegionBottom();
    dragSeparator(30);
    await expect.poll(() => Math.round(checksRegionBottom() - resizedBottom)).toBe(30);
  });
});

function createFakeFileReader() {
  const reads: { cwd: string; path: string }[] = [];
  const client = {
    async readFileConditional(cwd: string, path: string) {
      reads.push({ cwd, path });
      return {
        status: "modified" as const,
        kind: "image" as const,
        path,
        mime: "image/png",
        size: 4,
        modifiedAt: "2026-12-01T00:00:00.000Z",
        bytes: new Uint8Array([1, 2, 3, 4]),
      };
    },
  } as unknown as DaemonClient;
  return { reads, client };
}

const PR_MARKDOWN_ACTIVITY: PrPaneActivity[] = [
  {
    provider: "github",
    id: "comment-1",
    kind: "comment",
    author: "alice",
    avatarColor: "#4f46e5",
    body: [
      "See #123 and [Docs](https://example.test/docs) and [Local](/etc/passwd) and src/index.ts",
      "![CommentLocal](/tmp/secret.png)",
      "![CommentUnc](\\\\\\\\attacker\\\\share\\\\x.png)",
      "![Badge](https://example.test/badge.png)",
    ].join("\n\n"),
    age: "2m",
    url: "https://example.test/pull/42#issuecomment-1",
  },
  {
    provider: "github",
    id: "review-1",
    kind: "review",
    author: "bob",
    avatarColor: "#16a34a",
    reviewState: "commented",
    body: "Review fixes other/repo#456 ![ReviewLocal](./secret.png)",
    age: "1m",
    url: "https://example.test/pull/42#pullrequestreview-1",
  },
  {
    provider: "github",
    id: "thread-comment-1",
    kind: "comment",
    author: "bob",
    avatarColor: "#16a34a",
    reviewId: "review-1",
    threadId: "thread-1",
    location: { path: "src/app.ts", line: 10, threadId: "thread-1" },
    body: "Thread references #789 ![ThreadLocal](file://attacker/share/x.png)",
    age: "1m",
    url: "https://example.test/pull/42#discussion_r1",
  },
];

const PR_MARKDOWN_DATA: PrPaneData = { ...pullRequest([]), activity: PR_MARKDOWN_ACTIVITY };

describe("pull request pane merge conflicts", () => {
  it("says what a conflicted pull request needs, and nothing once it can merge", () => {
    const pane = mountPane({ ...pullRequest(successfulChecks(1)), conflictsWith: "main" });
    expect(within(pane).getByText("Merge conflicts")).toBeTruthy();
    expect(within(pane).getByText("Update from main and resolve them")).toBeTruthy();

    renderPane(pullRequest(successfulChecks(1)));

    expect(within(pane).queryByText("Merge conflicts")).toBeNull();
  });
});

describe("pull request pane Markdown safety and forge shorthand", () => {
  it("never calls client.readFile for local or UNC images across comments, reviews, and threads while keeping #123 and https links", async () => {
    const { reads, client: fakeClient } = createFakeFileReader();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement("div");
    container.style.height = "900px";
    container.style.width = "600px";
    container.style.display = "flex";
    container.style.flexDirection = "column";
    document.body.appendChild(container);
    root = createRegistriesRoot(container);
    act(() =>
      root?.render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaInsetsContext.Provider value={NO_INSETS}>
            <ToastApiProvider api={silentToasts}>
              <AssistantFileLinkResolverProvider
                serverId="server-1"
                workspaceRoot="/repo"
                client={fakeClient}
              >
                <ForgeShorthandProvider
                  forge="github"
                  remoteUrl="https://github.com/acme/widgets.git"
                  forgeWeb={null}
                >
                  <PullRequestPane
                    serverId="server-1"
                    cwd="/repo"
                    data={PR_MARKDOWN_DATA}
                    activityLoading={false}
                  />
                </ForgeShorthandProvider>
              </AssistantFileLinkResolverProvider>
            </ToastApiProvider>
          </SafeAreaInsetsContext.Provider>
        </QueryClientProvider>,
      ),
    );

    await expect.poll(() => container?.textContent).toContain("CommentLocal");
    await expect.poll(() => container?.textContent).toContain("ReviewLocal");
    await expect.poll(() => container?.textContent).toContain("ThreadLocal");
    await settleLayout();

    expect(reads).toEqual([]);

    const links = Array.from(container.querySelectorAll("a")).map((a) => ({
      text: a.textContent,
      href: a.getAttribute("href"),
    }));
    expect(links).toContainEqual(expect.objectContaining({ text: "#123" }));
    expect(links).toContainEqual(expect.objectContaining({ text: "other/repo#456" }));
    expect(links).toContainEqual(expect.objectContaining({ text: "#789" }));
    expect(links).toContainEqual(
      expect.objectContaining({ text: "Docs", href: "https://example.test/docs" }),
    );
    expect(links.some((l) => l.text === "Local" || l.text === "src/index.ts")).toBe(false);

    const imgs = Array.from(container.querySelectorAll("img"));
    expect(imgs.map((img) => img.getAttribute("alt"))).not.toContain("CommentLocal");
    expect(imgs.map((img) => img.getAttribute("alt"))).not.toContain("CommentUnc");
    expect(imgs.map((img) => img.getAttribute("alt"))).not.toContain("ReviewLocal");
    expect(imgs.map((img) => img.getAttribute("alt"))).not.toContain("ThreadLocal");
  });
});
