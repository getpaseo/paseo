import { describe, expect, it } from "vitest";
import { measureWidePluginHeaderButtonsMaxWidth, partitionPluginHeaderButtons } from "./layout";

describe("plugin header buttons layout", () => {
  it("partitions inline buttons and overflow identically to the wide width budget", () => {
    expect(partitionPluginHeaderButtons(["a", "b", "c", "d"], false, 1100)).toEqual({
      visible: ["a", "b", "c"],
      overflow: ["d"],
    });
    expect(partitionPluginHeaderButtons(["a", "b", "c"], false, 950)).toEqual({
      visible: ["a"],
      overflow: ["b", "c"],
    });
    expect(partitionPluginHeaderButtons(["a", "b"], true, 1200)).toEqual({
      visible: ["a"],
      overflow: ["b"],
    });

    expect(measureWidePluginHeaderButtonsMaxWidth(0, 1100)).toBe(0);
    expect(measureWidePluginHeaderButtonsMaxWidth(1, 1100)).toBe(160);
    expect(measureWidePluginHeaderButtonsMaxWidth(2, 1100)).toBe(328);
    expect(measureWidePluginHeaderButtonsMaxWidth(3, 1100)).toBe(496);
    expect(measureWidePluginHeaderButtonsMaxWidth(4, 1100)).toBe(536);
    expect(measureWidePluginHeaderButtonsMaxWidth(3, 950)).toBe(200);
  });
});
