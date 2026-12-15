import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "./button";
import { Shortcut } from "./shortcut";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function mount(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(node));
  // A modifier press is how a desktop browser that cannot report a fine pointer proves it has a keyboard.
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true }));
  });
}

function colorOf(element: Element, property: "color" | "backgroundColor"): string {
  return getComputedStyle(element)[property];
}

/** The element that carries the button's label color: the one whose first text node is the label. */
function labelOf(): HTMLElement {
  const label = [...document.querySelectorAll<HTMLElement>("*")].find((element) =>
    [...element.childNodes].some(
      (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.startsWith("Submit"),
    ),
  );
  if (!label) throw new Error("no button label");
  return label;
}

function badgeText(): HTMLElement {
  const text = [...document.querySelectorAll<HTMLElement>("*")].find(
    (element) => element.textContent === "K" && element.children.length === 0,
  );
  if (!text) throw new Error("no shortcut badge text");
  return text;
}

describe("Shortcut inside a Button", () => {
  it.each(["default", "destructive"] as const)(
    "reads in the %s button's foreground color",
    (variant) => {
      mount(
        <Button variant={variant}>
          Submit <Shortcut keys={["K"]} />
        </Button>,
      );
      const label = labelOf();
      const button = document.querySelector<HTMLElement>('[role="button"]');
      if (!button) throw new Error("no button");

      expect(colorOf(badgeText(), "color")).toBe(colorOf(label, "color"));
      expect(colorOf(badgeText(), "color")).not.toBe(colorOf(button, "backgroundColor"));
    },
  );

  it("keeps the neutral badge on a secondary button", () => {
    mount(
      <Button variant="secondary">
        Submit <Shortcut keys={["K"]} />
      </Button>,
    );
    const label = labelOf();

    expect(colorOf(badgeText(), "color")).not.toBe(colorOf(label, "color"));
  });
});
