import React, { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resizeTo } from "@/test/resize";
import type { DiffLine } from "@/utils/tool-call-parsers";
import { i18n } from "@/i18n/i18next";
import { DiffViewer } from "./diff-viewer";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; top: 0; left: 0; width: 600px; display: flex; flex-direction: column;";
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const SHORT: DiffLine = { type: "add", content: "+const added = true;" };
const LONG: DiffLine = { type: "context", content: ` ${"wide ".repeat(400)}` };

/** The row behind a line of text, which carries the line's background. */
function row(text: string): DOMRect {
  const found = Array.from(host.querySelectorAll<HTMLElement>("div")).find(
    (element) => element.textContent === text,
  );
  if (!found) throw new Error(`No diff row reads ${text}`);
  return found.getBoundingClientRect();
}

function scroller(): HTMLElement {
  const found = Array.from(host.querySelectorAll<HTMLElement>("div")).find(
    (element) => getComputedStyle(element).overflowX === "auto",
  );
  if (!found) throw new Error("The diff has no horizontal scroller");
  return found;
}

/** A row's background runs from one edge of the diff's viewport to the other. */
function expectRowFillsScroller(text: string) {
  const viewport = scroller();
  const left = viewport.getBoundingClientRect().left;
  expect(row(text).left).toBeCloseTo(left, 0);
  expect(row(text).right).toBeCloseTo(left + viewport.clientWidth, 0);
}

it("fills its width with line backgrounds and follows a resize without committing React", async () => {
  const onCommit = vi.fn();
  const lines = [SHORT];
  await act(async () =>
    root.render(
      <Profiler id="diff" onRender={onCommit}>
        <DiffViewer diffLines={lines} />
      </Profiler>,
    ),
  );
  await act(() => resizeTo(host, 600));
  expect(scroller().getBoundingClientRect().width).toBeCloseTo(600, 0);
  expectRowFillsScroller(SHORT.content);
  onCommit.mockClear();

  for (const width of [580, 560, 540, 520]) {
    await act(() => resizeTo(host, width));
    expect(scroller().getBoundingClientRect().width).toBeCloseTo(width, 0);
    expectRowFillsScroller(SHORT.content);
  }

  expect(onCommit).not.toHaveBeenCalled();
});

it("scrolls a long line sideways and stretches the other rows to match it", async () => {
  await act(async () => root.render(<DiffViewer diffLines={[SHORT, LONG]} />));
  await act(() => resizeTo(host, 600));

  expect(scroller().scrollWidth).toBeGreaterThan(600);
  expect(row(SHORT.content).width).toBeCloseTo(row(LONG.content).width, 0);
});
