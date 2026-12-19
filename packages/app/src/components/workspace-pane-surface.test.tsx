/**
 * @vitest-environment jsdom
 */
import { act } from "@testing-library/react";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspacePaneSurface } from "@/components/workspace-pane-surface";
import { lightTheme } from "@/styles/theme";

let root: Root | null = null;
let container: HTMLElement | null = null;

function renderSurface(element: React.ReactElement): HTMLElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(element);
  });
  return container.firstElementChild as HTMLElement;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("WorkspacePaneSurface", () => {
  it("paints the pane page colour and clips its children", () => {
    const surface = renderSurface(<WorkspacePaneSurface testID="pane" />);
    const style = getComputedStyle(surface);

    expect(style.backgroundColor).toBe(hexToRgb(lightTheme.colors.surface0));
    expect(style.overflowX).toBe("hidden");
    expect(style.overflowY).toBe("hidden");
    expect(style.position).toBe("relative");
  });

  it("leaves the surface unpainted when the pane is not the page owner", () => {
    const surface = renderSurface(<WorkspacePaneSurface painted={false} testID="pane" />);
    const style = getComputedStyle(surface);

    expect(style.backgroundColor).not.toBe(hexToRgb(lightTheme.colors.surface0));
    expect(style.overflowX).not.toBe("hidden");
  });
});

function hexToRgb(hex: string): string {
  const value = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
}
