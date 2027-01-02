import React from "react";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import * as Clipboard from "expo-clipboard";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent, page } from "vitest/browser";
import { ToastApiProvider } from "@/contexts/toast-context";
import { createRegistriesRoot } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { SILENT_TOASTS, surfaceProps } from "./gpui-surface-fixtures";
import { DiffSurface } from "./surface.gpui";
import type { DiffScrollState } from "./types";
import { diffFocusRequestKey } from "./use-focus-request";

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

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const VIEWPORT_HEIGHT = 600;
// 600px of 18px rows is 33 rows. The window keeps a few viewports around that, never the document.
const MAX_MOUNTED_LINES = 200;

let root: ReturnType<typeof createRegistriesRoot> | null = null;
let container: HTMLDivElement | null = null;
let queryClient: QueryClient;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  if (window.innerWidth !== 1280 || window.innerHeight !== 800) {
    await page.viewport(1280, 800);
  }
  // Park the pointer outside the diff so a hover left by an earlier file never opens the sticky header's tooltip mid-scroll.
  await userEvent.hover(document.documentElement, { position: { x: 1000, y: 700 } });
  await Clipboard.setStringAsync("");
  await i18n.changeLanguage("en");
  queryClient = new QueryClient();
  container = document.createElement("div");
  container.style.cssText = `width: 900px; height: ${VIEWPORT_HEIGHT}px; display: flex; flex-direction: column;`;
  document.body.appendChild(container);
  root = createRegistriesRoot(container);
});

afterEach(() => {
  root?.unmount();
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

let commits = 0;
function countCommit() {
  commits += 1;
}

function render(overrides: Partial<Parameters<typeof surfaceProps>[0]> = {}) {
  const props = surfaceProps({ files: LARGE_DIFF, ...overrides });
  root?.render(
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <QueryClientProvider client={queryClient}>
          <ToastApiProvider api={SILENT_TOASTS}>
            <PortalProvider>
              <React.Profiler id="diff" onRender={countCommit}>
                <DiffSurface {...props} />
              </React.Profiler>
            </PortalProvider>
          </ToastApiProvider>
        </QueryClientProvider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>,
  );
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

function mountedTexts(): (string | null)[] {
  return mountedLines().map((line) => line.textContent);
}

function offsetInViewport(line: HTMLElement | undefined): number {
  const viewportTop = byTestId("git-diff-scroll").getBoundingClientRect().top;
  return (line?.getBoundingClientRect().top ?? Number.NaN) - viewportTop;
}

/** The first line that starts inside the viewport, and how far down it starts. */
function topVisibleLine(): { text: string; offset: number } {
  const line = mountedLines().find((candidate) => offsetInViewport(candidate) >= 0);
  return { text: line?.textContent ?? "", offset: offsetInViewport(line) };
}

/** Waits until scrolling, mounting and measuring have stopped changing what is on screen. */
async function layoutSettled() {
  let previous = "";
  let unchanged = 0;
  function countUnchanged(): number {
    const scroll = byTestId("git-diff-scroll");
    const lines = mountedTexts();
    const current = [
      scroll.scrollTop,
      scroll.scrollHeight,
      lines.length,
      lines[0],
      offsetInViewport(mountedLines()[0]),
    ].join("|");
    unchanged = current === previous ? unchanged + 1 : 0;
    previous = current;
    return unchanged;
  }
  await expect.poll(countUnchanged, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
}

async function scrollTo(top: number) {
  byTestId("git-diff-scroll").scrollTop = top;
  await layoutSettled();
}

function renderedHeight(line: HTMLElement | undefined): number {
  return line?.getBoundingClientRect().height ?? Number.NaN;
}

function setContainerWidth(width: number) {
  if (container) container.style.width = `${width}px`;
}

async function setViewportWidth(width: number) {
  setContainerWidth(width);
  await layoutSettled();
}

async function rightClick(element: HTMLElement) {
  await userEvent.click(element, { button: "right" });
  await expect
    .poll(() => document.querySelector('[data-testid="diff-source-context-menu"]'))
    .not.toBeNull();
}

async function chooseMenuItem(testId: string) {
  await userEvent.click(byTestId(testId));
}

/** Lines that wrap onto more rows than their character count suggests. */
function wrappingLines(): string[] {
  const word = "w".repeat(70);
  return Array.from({ length: LINES_PER_FILE }, (_, line) => `${line} ${word} ${word} ${word}`);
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

describe.each([
  { name: "unwrapped", wrapLines: false },
  { name: "wrapped", wrapLines: true },
])("GPUI DiffSurface renders while scrolling ($name)", ({ wrapLines }) => {
  it("does not render while the scroll stays within one window step", async () => {
    const scrollStateRef = { current: { verticalOffset: 0, horizontalOffsets: {} } };
    render({ wrapLines, scrollStateRef });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();
    // The window moves every half viewport: 1200 to 1499 is one step.
    await scrollTo(1210);
    commits = 0;

    for (const top of [1230, 1300, 1450, 1499, 1201]) {
      byTestId("git-diff-scroll").scrollTop = top;
      await expect.poll(() => scrollStateRef.current.verticalOffset).toBe(top);
    }
    await layoutSettled();
    expect(commits).toBe(0);

    await scrollTo(1800);
    expect(commits).toBeGreaterThan(0);
  });
});

describe("GPUI DiffSurface wrapped width changes", () => {
  const files = [addedFile(0, wrappingLines())];

  it("drops the heights measured at another width", async () => {
    setContainerWidth(1000);
    render({ files, wrapLines: true });
    await layoutSettled();
    const openedWide = byTestId("git-diff-scroll").scrollHeight;
    const line = mountedTexts()[1] ?? "";
    const wideHeight = renderedHeight(lineElement(line));
    root?.render(null);
    await expect.poll(() => mountedLines().length).toBe(0);

    setContainerWidth(500);
    render({ files, wrapLines: true });
    await layoutSettled();
    expect(renderedHeight(lineElement(line))).toBeGreaterThan(wideHeight);
    for (let top = 1000; top <= 6000; top += 1000) await scrollTo(top);
    await scrollTo(0);
    await setViewportWidth(1000);

    expect(renderedHeight(lineElement(line))).toBe(wideHeight);
    // Heights from the narrow width would make the document taller than one opened wide.
    expect(byTestId("git-diff-scroll").scrollHeight).toBeLessThanOrEqual(openedWide);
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
    const before = topVisibleLine();
    expect(scrollStateRef.current.verticalOffset).toBe(8000);

    root?.render(null);
    await expect.poll(() => mountedLines().length).toBe(0);
    render({ scrollStateRef });

    await expect.poll(() => scrollStateRef.current.verticalOffset).toBe(8000);
    await expect.poll(topVisibleLine).toEqual(before);
  });

  it("reopens a wrapped diff on the line that was being read", async () => {
    const files = [addedFile(0, wrappingLines())];
    const scrollStateRef: { current: DiffScrollState } = {
      current: { verticalOffset: 0, horizontalOffsets: {} },
    };
    render({ files, wrapLines: true, scrollStateRef });
    await expect.poll(() => mountedLines().length).toBeGreaterThan(0);
    // Read down the file, so the rows above the final position have all been measured.
    for (let top = 500; top <= 6000; top += 500) await scrollTo(top);
    const before = topVisibleLine();

    root?.render(null);
    await expect.poll(() => mountedLines().length).toBe(0);
    render({ files, wrapLines: true, scrollStateRef });
    await expect.poll(() => mountedLines().length).toBeGreaterThan(0);
    await layoutSettled();

    expect(topVisibleLine().text).toBe(before.text);
    expect(Math.abs(topVisibleLine().offset - before.offset)).toBeLessThan(2);
  });

  it("keeps the visible lines still when scrolling up into lines that wrap further than guessed", async () => {
    const lines = wrappingLines();
    render({ files: [addedFile(0, lines)], wrapLines: true });
    await expect.poll(() => lineElement(lines[0] ?? "")).toBeDefined();
    const scroll = byTestId("git-diff-scroll");
    // GPUI has no CSS scroll anchoring, so the browser's must not stand in for the surface's.
    scroll.style.overflowAnchor = "none";

    // Only the rows near the top have been measured. Jump past them, then walk back up.
    await scrollTo(scroll.scrollHeight);
    for (let step = 0; step < 12; step += 1) {
      const reference = topVisibleLine();
      await scrollTo(scroll.scrollTop - 250);
      const moved = offsetInViewport(lineElement(reference.text)) - reference.offset;
      expect(Math.abs(moved - 250)).toBeLessThan(2);
    }
  });

  it("fills the viewport after wrapping is turned off on a scrolled diff", async () => {
    const files = [addedFile(0, wrappingLines())];
    render({ files, wrapLines: true });
    await expect.poll(() => mountedLines().length).toBeGreaterThan(0);
    const scroll = byTestId("git-diff-scroll");
    await scrollTo(scroll.scrollHeight / 2);

    render({ files, wrapLines: false });
    await layoutSettled();

    expect(offsetInViewport(mountedLines()[0])).toBeLessThanOrEqual(0);
    const last = mountedLines().at(-1)?.getBoundingClientRect().bottom;
    expect(last).toBeGreaterThanOrEqual(scroll.getBoundingClientRect().bottom);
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

    const headers = document.querySelectorAll('[data-testid$="-header-content"]').length;
    expect(headers).toBeGreaterThan(0);
    expect(headers).toBeLessThan(60);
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

  it("keeps Select All through a font size change", async () => {
    const files = [addedFile(0, [FIRST_LINE, LAST_LINE])];
    render({ files });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();
    await rightClick(lineElement(FIRST_LINE)!);
    await chooseMenuItem("diff-source-select-all");

    render({ files, codeFontSize: 16 });
    await layoutSettled();
    await rightClick(lineElement(FIRST_LINE)!);
    await chooseMenuItem("diff-source-copy-selection");

    const expected = [HUNK_HEADER, FIRST_LINE, LAST_LINE].join("\n");
    await expect.poll(() => Clipboard.getStringAsync()).toBe(expected);
  });

  // macOS Ctrl+click opens the menu without reporting a press.
  it.each([
    { earlier: "right" as const, name: "a menu opened on another line" },
    { earlier: "left" as const, name: "a click on another line" },
  ])("acts on no line when the menu opens without a press after $name", async ({ earlier }) => {
    render({ files: [addedFile(0, [FIRST_LINE, LAST_LINE])] });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();
    if (earlier === "right") {
      await rightClick(lineElement(FIRST_LINE)!);
      await userEvent.keyboard("{Escape}");
      await expect
        .poll(() => document.querySelector('[data-testid="diff-source-context-menu"]'))
        .toBeNull();
    } else {
      await userEvent.click(lineElement(FIRST_LINE)!);
    }

    lineElement(LAST_LINE)!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 80 }),
    );
    await expect.poll(() => byTestId("diff-source-copy-line")).toBeDefined();

    expect(byTestId("diff-source-copy-line").getAttribute("aria-disabled")).toBe("true");
    expect(byTestId("diff-source-copy-selection").getAttribute("aria-disabled")).toBe("true");
  });

  it("drops Select All when the diff is replaced", async () => {
    render({ files: [addedFile(0, [FIRST_LINE])] });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();
    await rightClick(lineElement(FIRST_LINE)!);
    await chooseMenuItem("diff-source-select-all");

    render({ files: [addedFile(0, [LAST_LINE])] });
    await expect.poll(() => lineElement(LAST_LINE)).toBeDefined();
    await rightClick(lineElement(LAST_LINE)!);
    await chooseMenuItem("diff-source-copy-selection");

    await expect.poll(() => Clipboard.getStringAsync()).toBe(LAST_LINE);
  });

  it("disables Copy Line when the press is not on a line", async () => {
    render({ files: [addedFile(0, [FIRST_LINE])] });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();

    const scroll = byTestId("git-diff-scroll");
    await userEvent.click(scroll, { button: "right", position: { x: 400, y: 500 } });
    await expect.poll(() => byTestId("diff-source-copy-line")).toBeDefined();

    expect(byTestId("diff-source-copy-line").getAttribute("aria-disabled")).toBe("true");
    expect(byTestId("diff-source-copy-selection").getAttribute("aria-disabled")).toBe("true");
  });
});

describe("GPUI DiffSurface sticky file headers", () => {
  function stickyHeader(): HTMLElement | null {
    return document.querySelector<HTMLElement>('[data-testid="git-diff-sticky-header"]');
  }

  it("pins the active file header at the top while scrolling across files", async () => {
    render();
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();
    expect(stickyHeader()).toBeNull();

    // Scroll deep into file-0 (past its inline header).
    await scrollTo(600);
    await expect.poll(() => stickyHeader()?.textContent).toContain("file-0.ts");
    expect(Math.abs(offsetInViewport(stickyHeader() ?? undefined))).toBeLessThan(1);

    // Scroll into file-1 (file-0 is 30px header + border + 201 * 18px = ~3649px tall).
    await scrollTo(4200);
    await expect.poll(() => stickyHeader()?.textContent).toContain("file-1.ts");
    expect(Math.abs(offsetInViewport(stickyHeader() ?? undefined))).toBeLessThan(1);

    // Returning to the very top clears the sticky overlay so only the inline header shows.
    await scrollTo(0);
    await expect.poll(() => stickyHeader()).toBeNull();
  });

  it("keeps the sticky header stationary on top while the next file header slides underneath and swaps at y = 0", async () => {
    const toggled: string[] = [];
    const shortFile = (index: number) =>
      addedFile(
        index,
        Array.from({ length: 30 }, (_, line) => lineText(index, line)),
      );
    render({
      files: [shortFile(0), shortFile(1), shortFile(2)],
      mode: { kind: "working" },
      onToggleFile: (path) => toggled.push(path),
    });
    await expect.poll(() => lineElement(lineText(0, 0))).toBeDefined();

    const file1HeaderTop =
      byTestId("diff-file-1").getBoundingClientRect().top -
      byTestId("git-diff-scroll").getBoundingClientRect().top;
    // Scroll until file-1's inline header is 15px from the top (halfway underneath file-0's sticky header).
    await scrollTo(file1HeaderTop - 15);
    await expect.poll(() => stickyHeader()?.textContent).toContain("file-0.ts");
    expect(Math.abs(offsetInViewport(stickyHeader() ?? undefined))).toBeLessThan(1);
    expect(offsetInViewport(byTestId("diff-file-1"))).toBeCloseTo(15, 0);

    // Lower half of the pinned header (covered area) hits the active pinned file-0, not file-1 underneath.
    const scrollRect = byTestId("git-diff-scroll").getBoundingClientRect();
    const hitDuringOverlap = document.elementFromPoint(scrollRect.left + 40, scrollRect.top + 22);
    expect(stickyHeader()?.contains(hitDuringOverlap)).toBe(true);
    await userEvent.click(byTestId("git-diff-sticky-header-toggle"), {
      position: { x: 40, y: 22 },
    });
    expect(toggled).toEqual(["src/file-0.ts"]);

    // At the exact boundary, file-1 swaps in at y = 0 (never leaving file-0 stuck on top).
    await scrollTo(file1HeaderTop);
    await expect.poll(() => stickyHeader()).toBeNull();
    expect(Math.abs(offsetInViewport(byTestId("diff-file-1")))).toBeLessThan(1);

    await scrollTo(file1HeaderTop + 1);
    await expect.poll(() => stickyHeader()?.textContent).toContain("file-1.ts");
    expect(Math.abs(offsetInViewport(stickyHeader() ?? undefined))).toBeLessThan(1);
  });

  it("toggles collapse when clicking the sticky header in working mode", async () => {
    const toggled: string[] = [];
    render({
      mode: { kind: "working" },
      onToggleFile: (path) => toggled.push(path),
    });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();

    await scrollTo(600);
    await expect.poll(() => stickyHeader()?.textContent).toContain("file-0.ts");
    await userEvent.click(byTestId("git-diff-sticky-header-toggle"));

    expect(toggled).toEqual(["src/file-0.ts"]);
  });

  it("shows the sticky header immediately after restoring a deep scroll position", async () => {
    const scrollStateRef: { current: DiffScrollState } = {
      current: { verticalOffset: 0, horizontalOffsets: {} },
    };
    render({ scrollStateRef });
    await expect.poll(() => lineElement(FIRST_LINE)).toBeDefined();
    await scrollTo(4200);
    await expect.poll(() => stickyHeader()?.textContent).toContain("file-1.ts");

    root?.render(null);
    await expect.poll(() => mountedLines().length).toBe(0);
    render({ scrollStateRef });

    await expect.poll(() => stickyHeader()?.textContent).toContain("file-1.ts");
    expect(Math.abs(offsetInViewport(stickyHeader() ?? undefined))).toBeLessThan(1);
  });

  it("scrolls to a requested focusPath in working mode", async () => {
    const consumed: string[] = [];
    render({
      mode: {
        kind: "working",
        focusPath: "src/file-2.ts",
        focusRequestId: 42,
        onFocusConsumed: (key) => consumed.push(key),
      },
    });

    await expect.poll(() => consumed).toEqual([diffFocusRequestKey("src/file-2.ts", 42)]);
    await expect.poll(() => lineElement(lineText(2, 0))).toBeDefined();
    await layoutSettled();
    expect(Math.abs(offsetInViewport(byTestId("diff-file-2")))).toBeLessThan(2);
  });

  it("scrolls to a requested focusPath when the target file arrives on a later render", async () => {
    const consumed: string[] = [];
    const mode = {
      kind: "working" as const,
      focusPath: "src/file-2.ts",
      focusRequestId: 43,
      onFocusConsumed: (key: string) => consumed.push(key),
    };
    render({ files: [], mode });
    await layoutSettled();
    expect(consumed).toEqual([]);

    render({ files: LARGE_DIFF, mode });
    await expect.poll(() => consumed).toEqual([diffFocusRequestKey("src/file-2.ts", 43)]);
    await expect.poll(() => lineElement(lineText(2, 0))).toBeDefined();
    await layoutSettled();
    expect(Math.abs(offsetInViewport(byTestId("diff-file-2")))).toBeLessThan(2);
  });
});
