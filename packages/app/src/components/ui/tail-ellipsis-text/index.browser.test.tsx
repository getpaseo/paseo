import React, { act, Suspense, use, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TailEllipsisText } from "./index";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const TEXT_STYLE = { fontSize: 16, fontFamily: "monospace" } as const;

function LabelRow({ text, width }: { text: string; width: number }) {
  const rowStyle = useMemo(() => ({ width, flexDirection: "row" as const }), [width]);
  return (
    <View style={rowStyle}>
      <TailEllipsisText text={text} style={TEXT_STYLE} testID="label" />
    </View>
  );
}

function renderLabel(text: string, width: number): void {
  act(() => root.render(<LabelRow text={text} width={width} />));
}

function shownLabel(): { text: string; visible: boolean } {
  const label = host.querySelector<HTMLElement>('[data-testid="label"]');
  if (!label) throw new Error("label did not render");
  return { text: label.textContent ?? "", visible: getComputedStyle(label).opacity !== "0" };
}

function mountAgain(text: string): void {
  act(() => root.unmount());
  root = createRoot(host);
  renderLabel(text, 400);
}

// How many texts keep their widths.
const REMEMBERED = 64;

/** Draws `text` until it is measured, then enough others to leave it the next one forgotten. */
async function drawThenFill(text: string): Promise<void> {
  mountAgain(text);
  await vi.waitFor(() => expect(shownLabel().visible).toBe(true));
  for (let index = 1; index < REMEMBERED; index += 1) mountAgain(`${text}, then ${index}`);
}

const neverLoads = new Promise<never>(() => {});

function NeverReady(): null {
  use(neverLoads);
  return null;
}

/** Renders `text` in a tree React throws away: its sibling suspends, so nothing commits. */
async function renderWithoutCommitting(text: string): Promise<void> {
  await act(async () =>
    root.render(
      <Suspense fallback={null}>
        <LabelRow text={text} width={400} />
        <NeverReady />
      </Suspense>,
    ),
  );
}

it("shows a replacement label that shares its shortened prefixes with the previous one", async () => {
  // Wide enough for "Ten second…" in monospace, too narrow for either full label.
  const width = 12 * 10;
  renderLabel("Ten second stream", width);
  await vi.waitFor(() => expect(shownLabel()).toEqual({ text: "Ten second…", visible: true }));

  renderLabel("Ten second thread", width);
  await vi.waitFor(() => expect(shownLabel()).toEqual({ text: "Ten second…", visible: true }));
});

it("shows a replacement label as wide as the previous one", async () => {
  renderLabel("Opus 4.7", 400);
  await vi.waitFor(() => expect(shownLabel()).toEqual({ text: "Opus 4.7", visible: true }));

  renderLabel("Opus 4.8", 400);
  await vi.waitFor(() => expect(shownLabel()).toEqual({ text: "Opus 4.8", visible: true }));
});

it("draws a text it has measured before on the first frame", async () => {
  const width = 12 * 10;
  renderLabel("Ten second replay", width);
  await vi.waitFor(() => expect(shownLabel()).toEqual({ text: "Ten second…", visible: true }));

  act(() => root.unmount());
  root = createRoot(host);
  renderLabel("Ten second replay", width);

  expect(shownLabel()).toEqual({ text: "Ten second…", visible: true });
});

// A model control swaps the raw model ID for the model's name once the models load.
it("does not shorten a text it has measured before to fit the narrower one it replaces", async () => {
  renderLabel("Claude Opus 4.6", 400);
  await vi.waitFor(() => expect(shownLabel()).toEqual({ text: "Claude Opus 4.6", visible: true }));
  act(() => root.unmount());
  root = createRoot(host);
  renderLabel("opus-4-6", 400);
  await vi.waitFor(() => expect(shownLabel()).toEqual({ text: "opus-4-6", visible: true }));

  renderLabel("Claude Opus 4.6", 400);

  expect(shownLabel()).toEqual({ text: "Claude Opus 4.6", visible: false });
  await vi.waitFor(() => expect(shownLabel()).toEqual({ text: "Claude Opus 4.6", visible: true }));
});

it("forgets the text drawn longest ago, not the one measured first", async () => {
  await drawThenFill("Drawn again");
  mountAgain("Drawn again");
  mountAgain("One text too many");

  mountAgain("Drawn again");

  expect(shownLabel().visible).toBe(true);
});

it("does not count a render that never commits as drawn", async () => {
  await drawThenFill("Never committed");
  act(() => root.unmount());
  root = createRoot(host);
  await renderWithoutCommitting("Never committed");
  mountAgain("Another text too many");

  mountAgain("Never committed");

  expect(shownLabel().visible).toBe(false);
});
