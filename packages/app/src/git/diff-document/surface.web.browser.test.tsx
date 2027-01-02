import React from "react";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ToastApiProvider } from "@/contexts/toast-context";
import { DragProvider } from "@/dnd";
import { createRegistriesRoot } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { seedSessionHosts } from "@/test/seed-session";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { WorkspaceScreenModelProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import type { ReviewDraftComment } from "@/review";
import { SILENT_TOASTS, surfaceProps } from "./gpui-surface-fixtures";
import { DiffSurface } from "./surface.web";

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const TEST_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TEST_PNG_BYTES = Uint8Array.from(atob(TEST_PNG_BASE64), (ch) => ch.charCodeAt(0));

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

function TestSurfaceProviders({
  queryClient: client,
  workspaceModel,
  children,
}: {
  queryClient: QueryClient;
  workspaceModel: ReturnType<typeof createTestWorkspaceScreenModel>;
  children: React.ReactNode;
}) {
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <QueryClientProvider client={client}>
          <ToastApiProvider api={SILENT_TOASTS}>
            <PortalProvider>
              <DragProvider>
                <WorkspaceScreenModelProvider model={workspaceModel}>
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

function renderSurface(overrides: Parameters<typeof surfaceProps>[0]) {
  const props = surfaceProps(overrides);
  const workspaceModel = createTestWorkspaceScreenModel(workspaceRef("srv-1", "ws-1"));
  root?.render(
    <TestSurfaceProviders queryClient={queryClient} workspaceModel={workspaceModel}>
      <DiffSurface {...props} />
    </TestSurfaceProviders>,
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

  it("keeps pinned headers above image diff cards during slide-under and allows click-to-collapse", async () => {
    const toggled: string[] = [];
    const readGitBlob = vi.fn(async () => ({
      status: "ok" as const,
      cwd: "/repo",
      ref: "HEAD",
      path: "assets/logo.png",
      mimeType: "image/png",
      size: TEST_PNG_BYTES.byteLength,
      base64Data: TEST_PNG_BASE64,
      requestId: "req-blob",
    }));
    const readFile = vi.fn(async () => ({
      mime: "image/png",
      size: TEST_PNG_BYTES.byteLength,
      bytes: TEST_PNG_BYTES,
      path: "assets/logo.png",
      kind: "image" as const,
      modifiedAt: "2026-12-29T00:00:00.000Z",
    }));
    seedSessionHosts(["srv-1"]);
    const controller = (
      getHostRuntimeStore() as unknown as {
        controllers: Map<string, HostRuntimeController>;
      }
    ).controllers.get("srv-1") as unknown as {
      updateSnapshot: (
        next: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    };
    const client = new DaemonClient({
      url: "ws://127.0.0.1:1/surface-web-image",
      clientId: "surface-web-image-test",
      reconnect: { enabled: false },
    });
    Object.assign(client, { readGitBlob, readFile });
    controller.updateSnapshot({ client, connectionStatus: "online" });

    try {
      const fileA = fileWithLines("src/a.ts", 10);
      const imageB: ParsedDiffFile = {
        path: "assets/logo.png",
        isNew: false,
        isDeleted: false,
        status: "binary",
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      const fileC = fileWithLines("src/c.ts", 40);

      renderSurface({
        files: [fileA, imageB, fileC],
        wrapLines: true,
        mode: {
          kind: "working",
          cwd: "/repo",
          fileRoot: "/repo",
          baseRef: "HEAD",
          workspaceFileDragScope: {
            serverId: "srv-1",
            workspaceId: "ws-1",
            resolvePath: (path) => path,
          },
        },
        onToggleFile: (path) => toggled.push(path),
      });

      await expect.poll(() => readGitBlob.mock.calls.length).toBeGreaterThan(0);
      await expect.poll(() => readFile.mock.calls.length).toBeGreaterThan(0);

      const scroller = document.querySelector<HTMLElement>('[data-testid="git-diff-scroll"]')!;
      const sectionB = document.querySelector<HTMLElement>(
        '[data-diff-header-path="assets/logo.png"]',
      )!.parentElement!;
      const sectionC = document.querySelector<HTMLElement>(
        '[data-diff-header-path="src/c.ts"]',
      )!.parentElement!;
      const fileBTop = Number(sectionB.style.top.replace("px", ""));
      const fileCTop = Number(sectionC.style.top.replace("px", ""));

      // 1) Slide imageB underneath src/a.ts's pinned header.
      scroller.scrollTop = fileBTop - 15;
      scroller.dispatchEvent(new Event("scroll"));
      await expect
        .poll(() =>
          document
            .querySelector('[data-diff-sticky-header-path="src/a.ts"]')
            ?.getAttribute("style"),
        )
        .toContain("display: block");

      const scrollerRect = scroller.getBoundingClientRect();
      const pinnedACanvas = document.querySelector<HTMLElement>(
        '[data-diff-sticky-header-path="src/a.ts"]',
      )!;
      const pinnedAHeader = document.querySelector<HTMLElement>(
        '[data-diff-header-path="src/a.ts"]',
      )!;
      const pinnedASection = pinnedAHeader.parentElement!;
      const imageSlot = Array.from(scroller.querySelectorAll<HTMLElement>("div")).find(
        (el) => Number.parseFloat(el.style.height) >= 480 && el.style.zIndex !== "",
      );
      expect(imageSlot).toBeDefined();
      expect(Number(getComputedStyle(pinnedACanvas).zIndex)).toBeGreaterThan(
        Number(getComputedStyle(imageSlot!).zIndex),
      );
      expect(Number(getComputedStyle(pinnedASection).zIndex)).toBeGreaterThan(
        Number(getComputedStyle(pinnedACanvas).zIndex),
      );
      expect(
        pinnedAHeader.contains(
          document.elementFromPoint(scrollerRect.left + 80, scrollerRect.top + 16),
        ),
      ).toBe(true);

      // 2) Scroll so imageB itself is pinned and src/c.ts slides underneath it (tests 480px boundary).
      scroller.scrollTop = fileCTop - 15;
      scroller.dispatchEvent(new Event("scroll"));
      await expect
        .poll(() =>
          document
            .querySelector('[data-diff-sticky-header-path="assets/logo.png"]')
            ?.getAttribute("style"),
        )
        .toContain("display: block");

      const pinnedBHeader = document.querySelector<HTMLElement>(
        '[data-diff-header-path="assets/logo.png"]',
      )!;
      const pinnedBCanvas = document.querySelector<HTMLElement>(
        '[data-diff-sticky-header-path="assets/logo.png"]',
      )!;
      expect(Number(getComputedStyle(pinnedBHeader.parentElement!).zIndex)).toBeGreaterThan(
        Number(getComputedStyle(pinnedBCanvas).zIndex),
      );
      expect(Number(getComputedStyle(pinnedBHeader.parentElement!).zIndex)).toBeGreaterThan(
        Number(getComputedStyle(sectionC).zIndex),
      );
      expect(
        pinnedBHeader.contains(
          document.elementFromPoint(scrollerRect.left + 80, scrollerRect.top + 16),
        ),
      ).toBe(true);

      await userEvent.click(pinnedBHeader, { position: { x: 80, y: 16 } });
      expect(toggled).toEqual(["assets/logo.png"]);

      // 3) Advance past imageB.bottom into src/c.ts and confirm swap boundary is clean.
      scroller.scrollTop = fileCTop;
      scroller.dispatchEvent(new Event("scroll"));
      await expect
        .poll(() =>
          document
            .querySelector('[data-diff-sticky-header-path="src/c.ts"]')
            ?.getAttribute("style"),
        )
        .toContain("display: block");
      const pinnedCHeader = document.querySelector<HTMLElement>(
        '[data-diff-header-path="src/c.ts"]',
      )!;
      expect(
        pinnedCHeader.contains(
          document.elementFromPoint(scrollerRect.left + 80, scrollerRect.top + 16),
        ),
      ).toBe(true);
    } finally {
      controller.updateSnapshot({ client: null, connectionStatus: "offline" });
    }
  });
});
