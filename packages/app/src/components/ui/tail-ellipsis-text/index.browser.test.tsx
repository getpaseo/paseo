import React, { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resizeTo } from "@/test/resize";
import { isShown } from "@/test/visibility";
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
  return { text: label.textContent ?? "", visible: isShown(label) };
}

const WIDE = 400;
// Wide enough for "Ten second…" in monospace, too narrow for the full labels below.
const NARROW = 12 * 10;

// Nothing waits here, so these see what is drawn before any layout event is delivered.
it("draws a text in full, or shortened at a word, before any layout event", () => {
  renderLabel("Ten second stream", WIDE);
  expect(shownLabel()).toEqual({ text: "Ten second stream", visible: true });

  act(() => root.unmount());
  root = createRoot(host);
  renderLabel("Ten second stream", NARROW);
  expect(shownLabel()).toEqual({ text: "Ten second…", visible: true });
});

it("fits a replacement text before any layout event", () => {
  renderLabel("opus-4-6", WIDE);
  renderLabel("Claude Opus 4.6", WIDE);
  expect(shownLabel()).toEqual({ text: "Claude Opus 4.6", visible: true });

  // The next text shares its shortened prefixes with the previous one.
  renderLabel("Ten second stream", NARROW);
  expect(shownLabel()).toEqual({ text: "Ten second…", visible: true });
  renderLabel("Ten second thread", NARROW);
  expect(shownLabel()).toEqual({ text: "Ten second…", visible: true });
});

it("fits the text again when only its box is resized", async () => {
  renderLabel("Ten second stream", WIDE);
  const row = host.firstElementChild;
  if (!(row instanceof HTMLElement)) throw new Error("row did not render");

  await act(() => resizeTo(row, NARROW));
  expect(shownLabel()).toEqual({ text: "Ten second…", visible: true });
  await act(() => resizeTo(row, WIDE));
  expect(shownLabel()).toEqual({ text: "Ten second stream", visible: true });
});
