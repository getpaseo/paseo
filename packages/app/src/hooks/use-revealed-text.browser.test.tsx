import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useRevealedText, type MarkdownPhase } from "./use-revealed-text";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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

describe("useRevealedText", () => {
  it("returns the full text synchronously on render when phase transitions out of streaming", () => {
    const renderValues: string[] = [];
    function Probe({ text, phase }: { text: string; phase: MarkdownPhase }) {
      const revealed = useRevealedText(text, phase);
      renderValues.push(revealed);
      return <span>{revealed}</span>;
    }

    const full = `Hello ${"world ".repeat(80)}done.`;
    act(() => root.render(<Probe text="Hello " phase="streaming" />));
    act(() => root.render(<Probe text={full} phase="streaming" />));

    renderValues.length = 0;
    act(() => root.render(<Probe text={full} phase="complete" />));

    // Must settle synchronously on the first render of "complete" without painting a truncated frame first.
    expect(renderValues[0]).toBe(full);
    expect(renderValues).toHaveLength(1);
    expect(host.textContent).toBe(full);
  });
});
