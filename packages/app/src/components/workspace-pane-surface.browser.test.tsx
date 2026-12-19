import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspacePaneSurface } from "@/components/workspace-pane-surface";
import { lightTheme } from "@/styles/theme";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const pageStyle = { backgroundColor: lightTheme.colors.surface0 };

let root: Root | null = null;
let container: HTMLElement | null = null;

function render(element: React.ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(element);
  });
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("WorkspacePaneSurface", () => {
  it("paints the same colour as the pane page token and clips its children", () => {
    const host = render(
      <>
        <WorkspacePaneSurface testID="surface" />
        <View testID="page" style={pageStyle} />
      </>,
    );
    const surface = getComputedStyle(host.querySelector('[data-testid="surface"]')!);
    const page = getComputedStyle(host.querySelector('[data-testid="page"]')!);

    expect(surface.backgroundColor).toBe(page.backgroundColor);
    expect(surface.overflowX).toBe("hidden");
    expect(surface.overflowY).toBe("hidden");
  });

  it("is a plain view when the surrounding workspace colour must show through", () => {
    const host = render(<WorkspacePaneSurface painted={false} testID="surface" />);
    const surface = getComputedStyle(host.querySelector('[data-testid="surface"]')!);

    expect(surface.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(surface.overflowX).toBe("visible");
  });
});
