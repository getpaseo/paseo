import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { createSettledPanelStore, SettledPanelContext } from "@/mobile-panels/settled-panel";
import { TitlebarDragRegion } from "./titlebar-drag-region";

vi.mock("@/constants/layout", () => ({ getIsElectronRuntime: () => true }));
vi.mock("@/constants/platform", () => ({ isNative: false }));

it.each(["agent", "agent-list"] as const)(
  "only renders drag and resize regions for %s",
  (target) => {
    const settled = createSettledPanelStore({ target, revision: 0 });
    const render = (inWorkspaceDrawer = false) =>
      renderToStaticMarkup(
        <SettledPanelContext.Provider value={settled}>
          <TitlebarDragRegion inWorkspaceDrawer={inWorkspaceDrawer} />
        </SettledPanelContext.Provider>,
      );
    const [visible, covered] =
      target === "agent" ? [render(), render(true)] : [render(true), render()];
    expect(visible).toContain("data-window-drag-region");
    expect(visible).toContain("no-drag");
    expect(covered).toBe("");
  },
);
