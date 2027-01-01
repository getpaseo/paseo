import React, { act } from "react";
import { View } from "react-native";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { layoutDelivery } from "@/test/resize";
import {
  assertDraftPreservedAcrossCenteredTransitions,
  resetProbeCounts,
  type DockRenderOptions,
} from "./draft-preservation-suite";
import { ComposerDock } from "./index";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("ComposerDock on web", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    resetProbeCounts();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function renderDock(options: DockRenderOptions) {
    act(() =>
      root.render(
        <View style={options.frameStyle}>
          <ComposerDock centered={options.centered} fullscreen={options.fullscreen}>
            {options.content}
            {options.composer}
            {options.overlay}
          </ComposerDock>
        </View>,
      ),
    );
  }

  const settleLayout = () => act(() => layoutDelivery(host));

  it("preserves child identity and draft state when centered flips true and false", async () => {
    await assertDraftPreservedAcrossCenteredTransitions({
      host,
      renderDock,
      settleLayout,
    });
  });
});
