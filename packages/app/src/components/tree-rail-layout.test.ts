import path from "path";
import { runInNewContext } from "node:vm";
import { transformFileSync, type TransformCaller } from "@babel/core";
import { describe, expect, it } from "vitest";
import * as panelStore from "@/stores/panel-store";
import {
  acceptTreeRailContainerMeasurement,
  resolveVisibleTreeRailWidth,
} from "@/components/tree-rail-layout";

/**
 * The resize drag calls the clamp on the native UI thread, which gets only the source the
 * worklets plugin emits plus the values that source captured. Web runs the original function.
 */
function resolveVisibleTreeRailWidthOnUiThread(): typeof resolveVisibleTreeRailWidth {
  const compiled = transformFileSync(path.resolve(__dirname, "tree-rail-layout.ts"), {
    babelrc: false,
    configFile: false,
    presets: ["babel-preset-expo"],
    caller: { name: "metro", platform: "android" } as TransformCaller,
  });
  const module = { exports: {} as { resolveVisibleTreeRailWidth: WorkletFunction } };
  new Function("exports", "require", compiled?.code ?? "")(module.exports, requireDependency);
  const worklet = module.exports.resolveVisibleTreeRailWidth;
  return runInNewContext(`(${worklet.__initData.code})`).bind({ __closure: worklet.__closure });
}

function requireDependency(specifier: string): typeof panelStore {
  if (specifier !== "@/stores/panel-store") {
    throw new Error(`Unexpected import in tree-rail-layout.ts: ${specifier}`);
  }
  return panelStore;
}

interface WorkletFunction {
  __initData: { code: string };
  __closure: Record<string, unknown>;
}

describe("tree rail layout", () => {
  it("keeps the last usable geometry while a retained panel is hidden", () => {
    const visibleContainerWidth = 900;
    const hiddenContainerWidth = acceptTreeRailContainerMeasurement(visibleContainerWidth, 0);

    expect(hiddenContainerWidth).toBe(visibleContainerWidth);
    expect(resolveVisibleTreeRailWidth(420, hiddenContainerWidth)).toBe(420);
  });

  it("clamps the rail after a usable narrow-container measurement", () => {
    const containerWidth = acceptTreeRailContainerMeasurement(900, 500);

    expect(resolveVisibleTreeRailWidth(420, containerWidth)).toBe(260);
  });

  it("clamps a drag on the UI thread when the rail keeps the default minimum", () => {
    const clamp = resolveVisibleTreeRailWidthOnUiThread();

    expect(clamp(100, 900, undefined)).toBe(180);
    expect(clamp(420, 500, undefined)).toBe(260);
  });
});
