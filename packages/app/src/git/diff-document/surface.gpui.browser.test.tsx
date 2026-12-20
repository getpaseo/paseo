import React, { act } from "react";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import * as Clipboard from "expo-clipboard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-context";
import { createRegistriesRoot } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { DiffSurface } from "./surface.gpui";
import type { DiffPalette, DiffScrollState, DiffSurfaceProps } from "./types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const PALETTE: DiffPalette = {
  surface: "rgb(1, 2, 3)",
  headerSurface: "rgb(1, 2, 3)",
  border: "rgb(9, 9, 9)",
  foreground: "rgb(240, 240, 240)",
  foregroundMuted: "rgb(120, 120, 120)",
  addition: "rgb(0, 200, 0)",
  deletion: "rgb(200, 0, 0)",
  additionBackground: "rgba(0, 128, 0, 0.15)",
  deletionBackground: "rgba(128, 0, 0, 0.1)",
  emptyBackground: "rgb(1, 2, 3)",
  selection: "rgb(0, 0, 255)",
  headerActiveSurface: "rgb(4, 5, 6)",
  headerBorder: "rgb(7, 8, 9)",
  statusSuccess: "rgb(0, 200, 0)",
  statusDanger: "rgb(200, 0, 0)",
  statusWarning: "rgb(200, 200, 0)",
  syntax: {},
};

const LINES_PER_FILE = 200;
const HUNK_HEADER = `@@ -1,0 +1,${LINES_PER_FILE} @@`;

function lineText(file: number, line: number): string {
  return `export const value_${file}_${line} = ${line};`;
}

function addedFile(index: number, lines: string[]): ParsedDiffFile {
  return {
    path: `src/file-${index}.ts`,
    isNew: true,
    isDeleted: false,
    additions: lines.length,
    deletions: 0,
    hunks: [
      {
        oldStart: 1,
        oldCount: 0,
        newStart: 1,
        newCount: lines.length,
        lines: [
          { type: "header", content: HUNK_HEADER },
          ...lines.map((content) => ({ type: "add" as const, content })),
        ],
      },
    ],
  };
}

function fileLines(file: number): string[] {
  return Array.from({ length: LINES_PER_FILE }, (_, line) => lineText(file, line));
}

const LARGE_DIFF = Array.from({ length: 5 }, (_, file) => addedFile(file, fileLines(file)));
const FIRST_LINE = lineText(0, 0);
const LAST_LINE = lineText(4, LINES_PER_FILE - 1);

const SILENT_TOASTS: ToastApi = { show: () => () => {}, copied: () => {}, error: () => {} };
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const VIEWPORT_HEIGHT = 600;
// 600px of 18px rows is 33 rows. The window keeps a few viewports around that, never the document.
const MAX_MOUNTED_LINES = 200;

let root: ReturnType<typeof createRegistriesRoot> | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await Clipboard.setStringAsync("");
  await i18n.changeLanguage("en");
  queryClient = new QueryClient();
  container = document.createElement("div");
  container.style.cssText = `width: 900px; height: ${VIEWPORT_HEIGHT}px; display: flex; flex-direction: column;`;
  document.body.appendChild(container);
  root = createRegistriesRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

function render(overrides: Partial<DiffSurfaceProps> & { wrapLines?: boolean } = {}) {
  const { wrapLines = false, ...props } = overrides;
  const surfaceProps = {
    files: LARGE_DIFF,
    mode: { kind: "commit" },
    displayPreferences: {
      layout: "unified",
      wrapLines,
      codeFontSize: 12,
      monoFontFamily: "monospace",
    },
    palette: PALETTE,
    headerTypography: { family: "sans-serif", size: 14, statSize: 12 },
    collapsedFilePaths: new Set<string>(),
    onToggleFile: () => {},
    selectedPath: null,
    onSelectPath: () => {},
    ...props,
  } as DiffSurfaceProps;
  act(() => {
    root?.render(
      <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
        <ViewportProvider>
          <QueryClientProvider client={queryClient}>
            <ToastApiProvider api={SILENT_TOASTS}>
              <PortalProvider>
                <DiffSurface {...surfaceProps} />
              </PortalProvider>
            </ToastApiProvider>
          </QueryClientProvider>
        </ViewportProvider>
      </SafeAreaInsetsContext.Provider>,
    );
  });
}

function byTestId(testId: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!element) throw new Error(`Missing ${testId}`);
  return element;
}

function mountedLines(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[data-testid^="diff-line-"]')];
}

function lineElement(text: string): HTMLElement | undefined {
  return mountedLines().find((line) => line.textContent?.endsWith(text));
}

function nextLayout() {
  return act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
}

function mountedTexts(): (string | null)[] {
  return mountedLines().map((line) => line.textContent);
}

async function scrollTo(top: number) {
  byTestId("git-diff-scroll").scrollTop = top;
  // Once for the scroll to mount rows, once for the heights those rows report.
  await nextLayout();
  await nextLayout();
}

async function rightClick(element: HTMLElement) {
  await act(async () => {
    await userEvent.click(element, { button: "right" });
  });
  await expect
    .poll(() => document.querySelector('[data-testid="diff-source-context-menu"]'))
    .not.toBeNull();
}

async function chooseMenuItem(testId: string) {
  await act(async () => {
    await userEvent.click(byTestId(testId));
  });
}

describe.each([
  { name: "unwrapped", wrapLines: false },
  { name: "wrapped", wrapLines: true },
])("GPUI DiffSurface virtualization ($name)", ({ wrapLines }) => {
  it("mounts only the rows near the viewport and reveals later rows on scroll", async () => {
    render({ wrapLines });

    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();
    expect(mountedLines().length).toBeLessThan(MAX_MOUNTED_LINES);
    expect(lineElement(LAST_LINE)).toBeUndefined();

    const scroll = byTestId("git-diff-scroll");
    // The unmounted rows still take their space, so the whole document can be scrolled.
    expect(scroll.scrollHeight).toBeGreaterThan(LINES_PER_FILE * LARGE_DIFF.length * 12);
    await scrollTo(scroll.scrollHeight);

    await expect.poll(() => lineElement(LAST_LINE)).toBeDefined();
    expect(lineElement(FIRST_LINE)).toBeUndefined();
    expect(mountedLines().length).toBeLessThan(MAX_MOUNTED_LINES);
  });
});

describe("GPUI DiffSurface scrolling", () => {
  it("restores a deep scroll position with the rows at that position mounted", async () => {
    const scrollStateRef: { current: DiffScrollState } = {
      current: { verticalOffset: 0, horizontalOffsets: {} },
    };
    render({ scrollStateRef });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();
    await scrollTo(8000);
    const visible = mountedTexts();
    expect(scrollStateRef.current.verticalOffset).toBe(8000);

    act(() => root?.render(null));
    render({ scrollStateRef });

    await expect.poll(() => byTestId("git-diff-scroll").scrollTop).toBe(8000);
    await expect.poll(mountedTexts).toEqual(visible);
  });

  it("keeps the visible lines still when scrolling up into lines that wrap further than guessed", async () => {
    // Words too long to share a row wrap onto more rows than the character count suggests.
    const word = "w".repeat(70);
    const lines = Array.from(
      { length: LINES_PER_FILE },
      (_, line) => `${line} ${word} ${word} ${word}`,
    );
    render({ files: [addedFile(0, lines)], wrapLines: true });
    await expect.poll(() => lineElement(lines[0] ?? "")).toBeDefined();
    const scroll = byTestId("git-diff-scroll");
    // GPUI has no CSS scroll anchoring, so the browser's must not stand in for the surface's.
    scroll.style.overflowAnchor = "none";

    // Only the rows near the top have been measured. Jump past them, then walk back up.
    await scrollTo(scroll.scrollHeight);
    const viewportTop = scroll.getBoundingClientRect().top;
    for (let step = 0; step < 12; step += 1) {
      const reference = mountedLines().find(
        (line) => line.getBoundingClientRect().top >= viewportTop,
      );
      const text = reference?.textContent ?? "";
      const top = reference?.getBoundingClientRect().top ?? Number.NaN;
      await scrollTo(scroll.scrollTop - 250);
      const moved = (lineElement(text)?.getBoundingClientRect().top ?? Number.NaN) - top;
      expect(Math.abs(moved - 250)).toBeLessThan(2);
    }
  });

  it("keeps an unwrapped file as wide as its longest line before that line is mounted", async () => {
    const lines = Array.from({ length: LINES_PER_FILE }, (_, line) => lineText(0, line));
    lines[LINES_PER_FILE - 1] = `const wide = "${"x".repeat(400)}";`;
    render({ files: [addedFile(0, lines)] });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();
    expect(lineElement(lines[LINES_PER_FILE - 1] ?? "")).toBeUndefined();

    const horizontal = byTestId("diff-file-0-horizontal-scroll");
    expect(horizontal.scrollWidth).toBeGreaterThan(2000);
  });

  it("mounts only the file headers near the viewport", async () => {
    const files = Array.from({ length: 300 }, (_, index) => addedFile(index, ["x"]));
    render({ files });
    await expect.poll(() => byTestId("diff-file-0")).toBeDefined();

    expect(document.querySelectorAll('[data-testid$="-header-content"]').length).toBeLessThan(60);
  });
});

describe("GPUI DiffSurface source context menu", () => {
  it("offers Copy, Copy Line, and Select All on a right-clicked line and copies that line", async () => {
    render();
    await expect.poll(() => lineElement(lineText(0, 3))).toBeDefined();

    await rightClick(lineElement(lineText(0, 3))!);

    expect(byTestId("diff-source-copy-selection").textContent).toContain("Copy");
    expect(byTestId("diff-source-copy-line").textContent).toContain("Copy line");
    expect(byTestId("diff-source-select-all").textContent).toContain("Select all");

    await chooseMenuItem("diff-source-copy-line");
    await expect.poll(() => Clipboard.getStringAsync()).toBe(lineText(0, 3));
  });

  it("copies the focused line with Copy when nothing is selected", async () => {
    render();
    await expect.poll(() => lineElement(lineText(0, 5))).toBeDefined();

    await rightClick(lineElement(lineText(0, 5))!);
    await chooseMenuItem("diff-source-copy-selection");

    await expect.poll(() => Clipboard.getStringAsync()).toBe(lineText(0, 5));
  });

  it("copies the source of every expanded file after Select All, including unmounted rows", async () => {
    render({ collapsedFilePaths: new Set(["src/file-1.ts"]) });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();

    await rightClick(lineElement(FIRST_LINE)!);
    await chooseMenuItem("diff-source-select-all");
    await rightClick(lineElement(FIRST_LINE)!);
    await chooseMenuItem("diff-source-copy-selection");

    const expanded = [0, 2, 3, 4].flatMap((file) => [HUNK_HEADER].concat(fileLines(file)));
    const expected = expanded.join("\n");
    await expect.poll(() => Clipboard.getStringAsync()).toBe(expected);
  });

  it("disables Copy Line when the press is not on a line", async () => {
    render({ files: [addedFile(0, [FIRST_LINE])] });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();

    const scroll = byTestId("git-diff-scroll");
    await act(async () => {
      await userEvent.click(scroll, { button: "right", position: { x: 400, y: 500 } });
    });
    await expect.poll(() => byTestId("diff-source-copy-line")).toBeDefined();

    expect(byTestId("diff-source-copy-line").getAttribute("aria-disabled")).toBe("true");
    expect(byTestId("diff-source-copy-selection").getAttribute("aria-disabled")).toBe("true");
  });
});
