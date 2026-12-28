import React from "react";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ToastApiProvider } from "@/contexts/toast-context";
import { createRegistriesRoot } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import type { ReviewDraftComment } from "@/review";
import { SILENT_TOASTS, surfaceProps } from "./gpui-surface-fixtures";
import { DiffSurface } from "./surface.web";

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

function fileWithLines(path: string, count: number): ParsedDiffFile {
  return {
    path,
    isNew: true,
    isDeleted: false,
    additions: count,
    deletions: 0,
    hunks: [
      {
        oldStart: 1,
        oldCount: 0,
        newStart: 1,
        newCount: count,
        lines: [
          { type: "header", content: `@@ -1,0 +1,${count} @@` },
          ...Array.from({ length: count }, (_, index) => ({
            type: "add" as const,
            content: `export const line_${index} = ${index};`,
          })),
        ],
      },
    ],
  };
}

let root: ReturnType<typeof createRegistriesRoot> | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient;

beforeEach(async () => {
  if (window.innerWidth !== 1280 || window.innerHeight !== 800) {
    await page.viewport(1280, 800);
  }
  await i18n.changeLanguage("en");
  queryClient = new QueryClient();
  container = document.createElement("div");
  container.style.cssText = "width: 900px; height: 420px; display: flex; flex-direction: column;";
  document.body.appendChild(container);
  root = createRegistriesRoot(container);
});

afterEach(() => {
  root?.unmount();
  container?.remove();
  root = null;
  container = null;
});

function renderSurface(overrides: Parameters<typeof surfaceProps>[0]) {
  const props = surfaceProps(overrides);
  const workspaceModel = createTestWorkspaceScreenModel(workspaceRef("srv-1", "ws-1"));
  root?.render(
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <QueryClientProvider client={queryClient}>
          <ToastApiProvider api={SILENT_TOASTS}>
            <PortalProvider>
              <WorkspaceScreenModelProvider model={workspaceModel}>
                <DiffSurface {...props} />
              </WorkspaceScreenModelProvider>
            </PortalProvider>
          </ToastApiProvider>
        </QueryClientProvider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>,
  );
}

describe("Web DiffSurface pinned header slide-under", () => {
  it("keeps the pinned header and its click target above inline review threads during overlap", async () => {
    const toggled: string[] = [];
    const fileA = fileWithLines("src/a.ts", 10);
    const fileB = fileWithLines("src/b.ts", 20);
    const comment: ReviewDraftComment = {
      id: "comment-1",
      filePath: "src/a.ts",
      side: "new",
      lineNumber: 10,
      body: "Inline review comment near the file boundary",
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    };
    const commentsByTarget = new Map<string, ReviewDraftComment[]>([
      ["src/a.ts:new:10", [comment]],
    ]);

    renderSurface({
      files: [fileA, fileB],
      wrapLines: true,
      mode: {
        kind: "working",
        reviewActions: {
          commentsByTarget,
          editor: null,
          onStartComment() {},
          onChangeEditorBody() {},
          onCancelEditor() {},
          onSaveEditor() {},
          onEditComment() {},
          onDeleteComment() {},
        },
      },
      onToggleFile: (path) => toggled.push(path),
    });

    await expect
      .poll(() => document.querySelector('[data-diff-header-path="src/a.ts"]'))
      .not.toBeNull();
    await expect.poll(() => document.querySelector('[data-diff-review="true"]')).not.toBeNull();

    const scroller = document.querySelector<HTMLElement>('[data-testid="git-diff-scroll"]')!;
    const review = document.querySelector<HTMLElement>('[data-diff-review="true"]')!;
    const sectionB = document.querySelector<HTMLElement>(
      '[data-diff-header-path="src/b.ts"]',
    )!.parentElement!;
    const fileBTop = Number(sectionB.style.top.replace("px", ""));

    // Scroll so the review comment tail sits directly behind src/a.ts's pinned header
    // and src/b.ts's header is halfway underneath it.
    scroller.scrollTop = fileBTop - 15;
    scroller.dispatchEvent(new Event("scroll"));
    await expect
      .poll(() =>
        document.querySelector('[data-diff-sticky-header-path="src/a.ts"]')?.getAttribute("style"),
      )
      .toContain("display: block");

    const scrollerRect = scroller.getBoundingClientRect();
    const pinnedCanvas = document.querySelector<HTMLElement>(
      '[data-diff-sticky-header-path="src/a.ts"]',
    )!;
    const pinnedHeader = document.querySelector<HTMLElement>('[data-diff-header-path="src/a.ts"]')!;
    const pinnedSection = pinnedHeader.parentElement!;

    const reviewZ = Number(getComputedStyle(review).zIndex);
    const pinnedCanvasZ = Number(getComputedStyle(pinnedCanvas).zIndex);
    const pinnedSectionZ = Number(getComputedStyle(pinnedSection).zIndex);
    const incomingSectionZ = Number(getComputedStyle(sectionB).zIndex);

    expect(pinnedCanvasZ).toBeGreaterThan(reviewZ);
    expect(pinnedSectionZ).toBeGreaterThan(pinnedCanvasZ);
    expect(pinnedSectionZ).toBeGreaterThan(incomingSectionZ);

    const hit = document.elementFromPoint(scrollerRect.left + 80, scrollerRect.top + 16);
    expect(pinnedHeader.contains(hit)).toBe(true);

    await userEvent.click(pinnedHeader, { position: { x: 80, y: 16 } });
    expect(toggled).toEqual(["src/a.ts"]);
  });
});
