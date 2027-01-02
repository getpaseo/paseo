import React, { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ModelBrowserRow, ModelRow } from "@/components/model-browser";
import { i18n } from "@/i18n/i18next";
import type { ProviderSelectionModelRow } from "@/provider-selection/provider-selection";
import { ViewportProvider } from "@/shell-layout/viewport-provider";

const ROW_WIDTH = 240;

function RowFrame({ width, children }: { width: number; children: React.ReactNode }) {
  const style = useMemo(() => ({ width }), [width]);
  return <View style={style}>{children}</View>;
}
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

function mount(node: React.ReactNode, width = ROW_WIDTH) {
  container = document.createElement("div");
  container.style.cssText = `width:${width}px;display:flex;flex-direction:column;overflow:hidden;`;
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <I18nextProvider i18n={i18n}>
        <ViewportProvider>
          <RowFrame width={width}>{node}</RowFrame>
        </ViewportProvider>
      </I18nextProvider>,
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

const FUSION_ROWS: readonly (ProviderSelectionModelRow & { sidekick: string })[] = [
  {
    favoriteKey: "claude:fusion-haiku",
    provider: "claude",
    providerLabel: "Devin",
    modelId: "fusion-haiku",
    modelLabel: "Fusion (GPT-6.2 Astra High Thinking + Claude Haiku 5.5 Medium)",
    sidekick: "Haiku",
  },
  {
    favoriteKey: "claude:fusion-opus",
    provider: "claude",
    providerLabel: "Devin",
    modelId: "fusion-opus",
    modelLabel: "Fusion (GPT-6.2 Astra High Thinking + Claude Opus 5.5 Medium)",
    sidekick: "Opus",
  },
];

function findVisibleModelLabel(row: HTMLElement): HTMLElement | null {
  const leaves = Array.from(row.querySelectorAll<HTMLElement>("*")).filter(
    (el) => el.children.length === 0 && el.textContent?.startsWith("Fusion"),
  );
  return (
    leaves.find((el) => {
      let node: HTMLElement | null = el;
      while (node && node !== row) {
        const style = getComputedStyle(node);
        if (style.opacity === "0" || style.visibility === "hidden") return false;
        node = node.parentElement;
      }
      return true;
    }) ?? null
  );
}

function mountModelRow(row: ProviderSelectionModelRow) {
  mount(
    <ModelRow row={row} serverId={null} isSelected={false} profiledRows={[]} onPress={NOOP} />,
    300,
  );
}

describe("ModelRow truncation", () => {
  it("keeps the trailing sidekick readable when a long paired model name truncates", async () => {
    const shown: string[] = [];
    for (const row of FUSION_ROWS) {
      mountModelRow(row);
      await expect
        .poll(() => {
          const item = document.querySelector<HTMLElement>(
            `[data-testid="model-row-${row.provider}-${row.modelId}"]`,
          );
          return item ? (findVisibleModelLabel(item)?.textContent ?? "") : "";
        })
        .not.toBe("");
      const item = document.querySelector<HTMLElement>(
        `[data-testid="model-row-${row.provider}-${row.modelId}"]`,
      )!;
      const label = findVisibleModelLabel(item)!;
      const text = label.textContent ?? "";
      expect(label.scrollWidth, `label clips its tail: ${text}`).toBeLessThanOrEqual(
        label.clientWidth + 1,
      );
      expect(text).toContain("…");
      expect(text).not.toContain("High Thinking…");
      shown.push(text);
      act(() => root?.unmount());
      container?.remove();
      root = null;
      container = null;
    }
    expect(shown[0]).toContain("Haiku");
    expect(shown[1]).toContain("Opus");
    expect(shown[0]).not.toBe(shown[1]);
  });
});

describe("ModelRow accessible name", () => {
  it("keeps the full model name for assistive technology when the label truncates", async () => {
    const row = FUSION_ROWS[0]!;
    mountModelRow(row);
    await expect
      .poll(() => {
        const item = document.querySelector<HTMLElement>(
          `[data-testid="model-row-${row.provider}-${row.modelId}"]`,
        );
        return item ? (findVisibleModelLabel(item)?.textContent ?? "") : "";
      })
      .toContain("…");
    expect(page.getByRole("button", { name: row.modelLabel, exact: true }).elements()).toHaveLength(
      1,
    );
  });
});
