/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useAutocomplete } from "./use-autocomplete";

const OPTIONS = ["first", "second", "third"];

function noop() {}

function arrowDown() {
  return { key: "ArrowDown", preventDefault: noop };
}

describe("useAutocomplete", () => {
  it("drops the highlighted choice when the same query moves to another scope", () => {
    const { result, rerender } = renderHook(
      ({ scope }) =>
        useAutocomplete({
          isVisible: true,
          options: OPTIONS,
          query: "rea",
          scope,
          onSelectOption: noop,
          optionsPosition: "below-input",
        }),
      { initialProps: { scope: "host:a" } },
    );
    const unchosen = result.current.selectedIndex;
    act(() => {
      result.current.onKeyPress(arrowDown());
    });
    expect(result.current.selectedIndex).not.toBe(unchosen);

    rerender({ scope: "host:b" });

    expect(result.current.selectedIndex).toBe(unchosen);
  });
});
