import { describe, expect, it } from "vitest";
import {
  resolveShortcutNavigationTarget,
  type OptionGeometry,
} from "./shortcut-listbox-navigation";

describe("resolveShortcutNavigationTarget", () => {
  it("returns null for an empty list", () => {
    expect(
      resolveShortcutNavigationTarget({
        enabledValues: [],
        currentValue: "a",
        key: "ArrowRight",
      }),
    ).toBeNull();
  });

  it("wraps linearly across single-row options for all arrow keys, Home, and End", () => {
    const enabledValues = ["a", "b", "c"];
    const singleRow: OptionGeometry[] = [
      { value: "a", left: 0, top: 0, width: 60, height: 28 },
      { value: "b", left: 68, top: 0, width: 60, height: 28 },
      { value: "c", left: 136, top: 0, width: 60, height: 28 },
    ];

    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "c",
        key: "ArrowRight",
        geometries: singleRow,
      }),
    ).toBe("a");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "a",
        key: "ArrowLeft",
        geometries: singleRow,
      }),
    ).toBe("c");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "a",
        key: "ArrowDown",
        geometries: singleRow,
      }),
    ).toBe("b");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "a",
        key: "ArrowUp",
        geometries: singleRow,
      }),
    ).toBe("c");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "b",
        key: "Home",
        geometries: singleRow,
      }),
    ).toBe("a");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "b",
        key: "End",
        geometries: singleRow,
      }),
    ).toBe("c");
  });

  it("moves vertically to the closest pill center across wrapped rows and clamps at edges", () => {
    const enabledValues = ["paseo", "explorer", "infra", "panta", "monorepo", "fleet", "work"];
    const multiRow: OptionGeometry[] = [
      // Row 1
      { value: "paseo", left: 0, top: 0, width: 70, height: 28 },
      { value: "explorer", left: 78, top: 0, width: 130, height: 28 },
      { value: "infra", left: 216, top: 1, width: 120, height: 28 },
      // Row 2
      { value: "panta", left: 0, top: 36, width: 64, height: 28 },
      { value: "monorepo", left: 72, top: 36, width: 160, height: 28 },
      { value: "fleet", left: 240, top: 36, width: 70, height: 28 },
      // Row 3
      { value: "work", left: 0, top: 72, width: 64, height: 28 },
    ];

    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "paseo",
        key: "ArrowDown",
        geometries: multiRow,
      }),
    ).toBe("panta");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "explorer",
        key: "ArrowDown",
        geometries: multiRow,
      }),
    ).toBe("monorepo");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "infra",
        key: "ArrowDown",
        geometries: multiRow,
      }),
    ).toBe("fleet");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "fleet",
        key: "ArrowUp",
        geometries: multiRow,
      }),
    ).toBe("infra");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "paseo",
        key: "ArrowUp",
        geometries: multiRow,
      }),
    ).toBe("paseo");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "work",
        key: "ArrowDown",
        geometries: multiRow,
      }),
    ).toBe("work");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues,
        currentValue: "infra",
        key: "ArrowRight",
        geometries: multiRow,
      }),
    ).toBe("panta");
  });

  it("returns the single enabled option when only one item matches", () => {
    expect(
      resolveShortcutNavigationTarget({
        enabledValues: ["fleet"],
        currentValue: "fleet",
        key: "ArrowRight",
      }),
    ).toBe("fleet");
    expect(
      resolveShortcutNavigationTarget({
        enabledValues: ["fleet"],
        currentValue: "missing",
        key: "ArrowDown",
      }),
    ).toBe("fleet");
  });
});
