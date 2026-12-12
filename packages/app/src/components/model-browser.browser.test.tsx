import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelBrowserRow } from "@/components/model-browser";
import { ViewportProvider } from "@/shell-layout/viewport-provider";

const ROW_WIDTH = 240;
const ROW_FRAME_STYLE = { width: ROW_WIDTH } as const;
const LEADING_STYLE = { width: 14, height: 14 } as const;
const TRAILING_STYLE = { width: 20, height: 20 } as const;
const LEADING_SLOT = <View style={LEADING_STYLE} />;
const TRAILING_SLOT = <View testID="row-trailing-action" style={TRAILING_STYLE} />;
const NOOP = () => {};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function mount(node: React.ReactNode) {
  container = document.createElement("div");
  container.style.cssText = `width:${ROW_WIDTH}px;display:flex;flex-direction:column;overflow:hidden;`;
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <ViewportProvider>
        <View style={ROW_FRAME_STYLE}>{node}</View>
      </ViewportProvider>,
    );
  });
}

describe("ModelBrowserRow truncation", () => {
  it("shrinks and ellipsizes a long label beside a description without overflowing", () => {
    mount(
      <ModelBrowserRow
        label="Opus 5.5 (Planner/Verifier with a very long profile name)"
        description="Claude · Extra high"
        selected
        selectionIndicator
        leadingSlot={LEADING_SLOT}
        trailingSlot={TRAILING_SLOT}
        onPress={NOOP}
        testID="long-profile-row"
      />,
    );

    const row = document.querySelector('[data-testid="long-profile-row"]');
    expect(row).toBeInstanceOf(HTMLElement);
    const rowRect = (row as HTMLElement).getBoundingClientRect();

    const trailing = document.querySelector('[data-testid="row-trailing-action"]');
    expect(trailing).toBeInstanceOf(HTMLElement);
    const trailingRect = (trailing as HTMLElement).getBoundingClientRect();

    // Trailing action stays inside the constrained row width.
    expect(trailingRect.right).toBeLessThanOrEqual(rowRect.right + 1);

    const labelEl = Array.from((row as HTMLElement).querySelectorAll<HTMLElement>("*")).find(
      (el) => el.children.length === 0 && el.textContent?.startsWith("Opus 5.5"),
    );
    expect(labelEl).toBeTruthy();
    const labelRect = labelEl!.getBoundingClientRect();

    // Label shrinks cleanly inside the 240px row and ellipsizes rather than overflowing.
    expect(rowRect.width).toBeLessThanOrEqual(ROW_WIDTH + 1);
    expect(labelRect.right).toBeLessThanOrEqual(trailingRect.left + 1);
    expect(labelEl!.scrollWidth).toBeGreaterThan(labelEl!.clientWidth);
  });

  it("ellipsizes a long label without a description inside a constrained row", () => {
    mount(
      <ModelBrowserRow
        label="Gemini 4 Neon (Planner/Verifier ultra long profile label)"
        selected
        selectionIndicator
        leadingSlot={LEADING_SLOT}
        onPress={NOOP}
        testID="long-label-only-row"
      />,
    );

    const row = document.querySelector('[data-testid="long-label-only-row"]') as HTMLElement;
    const rowRect = row.getBoundingClientRect();
    const labelEl = Array.from(row.querySelectorAll<HTMLElement>("*")).find(
      (el) => el.children.length === 0 && el.textContent?.startsWith("Gemini 4 Neon"),
    );
    expect(labelEl).toBeTruthy();
    expect(rowRect.width).toBeLessThanOrEqual(ROW_WIDTH + 1);
    expect(labelEl!.getBoundingClientRect().right).toBeLessThanOrEqual(rowRect.right + 1);
    expect(labelEl!.scrollWidth).toBeGreaterThan(labelEl!.clientWidth);
  });

  it("truncates a long description before shrinking a short label", () => {
    mount(
      <ModelBrowserRow
        label="Bursty"
        description="Emits tokens in uneven bursts separated by idle gaps, representing long descriptions"
        leadingSlot={LEADING_SLOT}
        onPress={NOOP}
        testID="short-label-long-desc-row"
      />,
    );

    const row = document.querySelector('[data-testid="short-label-long-desc-row"]') as HTMLElement;
    const labelEl = Array.from(row.querySelectorAll<HTMLElement>("*")).find(
      (el) => el.children.length === 0 && el.textContent === "Bursty",
    );
    const descEl = Array.from(row.querySelectorAll<HTMLElement>("*")).find(
      (el) => el.children.length === 0 && el.textContent?.startsWith("Emits tokens"),
    );
    expect(labelEl).toBeTruthy();
    expect(descEl).toBeTruthy();
    // Short label keeps its exact width (zero truncation) while description fills and ellipsizes.
    expect(labelEl!.scrollWidth).toBe(labelEl!.clientWidth);
    expect(descEl!.scrollWidth).toBeGreaterThan(descEl!.clientWidth);
  });
});
