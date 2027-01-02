import { page } from "vitest/browser";
import { afterEach, expect, it } from "vitest";
import {
  mountPromptRow,
  pillsIn,
  selectsExactly,
  unmountPromptRows,
} from "./prompt-row.browser-support";
import { createFindViewport } from "./viewport.web";
import type { ChatFindProps } from "./types";
import type { MessageRegion, StreamViewportHandle } from "../strategy";

interface Capture {
  region?: () => MessageRegion | null;
}

function transcript(messageId: string, blocks: string[]): HTMLElement {
  const root = document.createElement("div");
  for (const [index, text] of blocks.entries()) {
    const row = document.createElement("div");
    row.setAttribute("data-history-row-id", `${messageId}:block:${index}`);
    row.setAttribute("data-message-id", messageId);
    row.innerHTML = `<div data-message-text="true"><div data-paseo-markdown-tag="p">${text}</div></div>`;
    root.append(row);
  }
  document.body.append(root);
  return root;
}

function viewport(root: HTMLElement, capture: Capture) {
  const handle: StreamViewportHandle = {
    scrollToBottom() {},
    prepareForViewportChange() {},
    collapseRow(_rowId, apply) {
      apply();
    },
    holdRow(_rowId, apply) {
      apply();
    },
    scrollToMessage(_messageId, options) {
      if (options?.region) capture.region = options.region;
    },
  };
  const bindings: Pick<ChatFindProps, "viewportRef" | "revealLoadedMessage" | "visibleMessageIds"> =
    {
      viewportRef: { current: handle },
      revealLoadedMessage: () => false,
      visibleMessageIds: new Set(["message-1"]),
    };
  return createFindViewport({
    getBindings: () => bindings,
    getRoot: () => root,
    highlightName: "paseo-chat-find-test",
  });
}

afterEach(() => {
  CSS.highlights.delete("paseo-chat-find-test");
  unmountPromptRows();
  document.head.querySelector("[data-find-test]")?.remove();
  document.body.replaceChildren();
});

it("counts occurrences across every block row of the message", async () => {
  const root = transcript("message-1", ["needle one needle", "no hits", "needle three"]);
  const capture: Capture = {};
  const found = await viewport(root, capture).reveal(
    "message-1",
    "needle",
    2,
    new AbortController().signal,
  );
  expect(found).toEqual({ occurrence: 2, count: 3 });
});

// The settle loop asks for the target position every frame while the viewport moves,
// and rows mount and unmount as it does. A flat index into the message would name a
// different occurrence each time the row set changed; the chosen row owns it instead.
it("keeps the chosen occurrence when an earlier row unmounts mid-scroll", async () => {
  const root = transcript("message-1", ["needle one needle", "needle three"]);
  const capture: Capture = {};
  const found = await viewport(root, capture).reveal(
    "message-1",
    "needle",
    2,
    new AbortController().signal,
  );
  expect(found).toEqual({ occurrence: 2, count: 3 });

  const settled = capture.region?.();
  expect(settled?.rowId).toBe("message-1:block:1");
  expect(highlightedText()).toEqual(["needle"]);
  expect(highlightedRow()).toBe("message-1:block:1");

  root.firstElementChild?.remove();
  // The spot is measured from its own row, so rows leaving above it change nothing.
  expect(capture.region?.()).toEqual(settled);
  expect(highlightedRow()).toBe("message-1:block:1");
});

function highlightedRanges(): Range[] {
  const highlight = CSS.highlights.get("paseo-chat-find-test");
  return highlight ? Array.from(highlight).filter((range) => range instanceof Range) : [];
}

function highlightedText(): string[] {
  return highlightedRanges().map((range) => range.toString());
}

function highlightedRow(): string | undefined {
  const row =
    highlightedRanges()[0]?.startContainer.parentElement?.closest<HTMLElement>(
      "[data-history-row-id]",
    );
  return row?.dataset.historyRowId;
}

it("waits for an asynchronous renderer before counting its matches", async () => {
  const root = transcript("message-1", ["needle"]);
  const content = root.querySelector('[data-message-text="true"]')!;
  content.setAttribute("aria-busy", "true");
  let settled = false;
  const reveal = viewport(root, {})
    .reveal("message-1", "needle", 0, new AbortController().signal)
    .then((result) => {
      settled = true;
      return result;
    });
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  expect(settled).toBe(false);
  content.textContent = "needle and another needle";
  content.removeAttribute("aria-busy");
  expect(await reveal).toEqual({ occurrence: 0, count: 2 });
});

function promptTranscript(...sources: string[]): HTMLElement {
  const root = document.body.appendChild(document.createElement("div"));
  for (const [index, source] of sources.entries()) {
    mountPromptRow(root, { messageId: "message-1", rowId: `message-1:block:${index}`, source });
  }
  return root;
}

it("steps through the occurrences inside one pill and scrolls to it", async () => {
  const root = promptTranscript('first line\nopen @"needle/needle.ts"');
  const pill = pillsIn(root)[0]!;
  const capture: Capture = {};

  const found = await viewport(root, capture).reveal(
    "message-1",
    "needle",
    1,
    new AbortController().signal,
  );

  expect(found).toEqual({ occurrence: 1, count: 2 });
  // The label's glyphs may reach a pixel past the pill's box.
  const region = capture.region!()!;
  const row = root.querySelector(`[data-history-row-id="${region.rowId}"]`)!;
  const top = row.getBoundingClientRect().top + region.top;
  expect(Math.abs(top - pill.getBoundingClientRect().top)).toBeLessThanOrEqual(1);
  expect(region.height).toBeGreaterThan(0);
  expect(highlightedRanges()).toHaveLength(1);
  expect(selectsExactly(highlightedRanges()[0]!, pill)).toBe(true);
});

it("keeps a match that starts at a pill in its row when an earlier row unmounts", async () => {
  const root = promptTranscript('@"needle/a.ts"', '@"needle/b.ts" last');
  const capture: Capture = {};

  await viewport(root, capture).reveal("message-1", "needle", 1, new AbortController().signal);
  root.firstElementChild?.remove();

  expect(capture.region?.()?.rowId).toBe("message-1:block:1");
  expect(selectsExactly(highlightedRanges()[0]!, pillsIn(root)[0]!)).toBe(true);
});

/** The share of `element`'s painted pixels that are close to pure magenta. */
async function magentaShare(element: Element): Promise<number> {
  const shot = await page.screenshot({ element, base64: true, save: false });
  const image = new Image();
  image.src = `data:image/png;base64,${shot}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  let count = 0;
  for (let index = 0; index < data.length; index += 4) {
    if (data[index]! > 240 && data[index + 1]! < 15 && data[index + 2]! > 240) count++;
  }
  return count / (canvas.width * canvas.height);
}

it("paints the highlight on a pill found by a directory its label leaves out", async () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.dataset.findTest = "true";
  style.textContent = "::highlight(paseo-chat-find-test) { background-color: rgb(255, 0, 255); }";
  const root = promptTranscript('Read @"docs/release notes.md"');
  const label = page.getByText("release notes.md", { exact: true }).element();
  expect(await magentaShare(label)).toBe(0);

  await viewport(root, {}).reveal("message-1", "docs/release", 0, new AbortController().signal);

  // Most of the label, well beyond the antialiasing a stray glyph would leave.
  expect(await magentaShare(label)).toBeGreaterThan(0.5);
});
