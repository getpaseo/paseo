// @vitest-environment jsdom
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const keyboardState = vi.hoisted(() => ({ hasSoftwareKeyboard: false }));

vi.mock("@/constants/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/platform")>();
  return {
    ...actual,
    isWeb: false,
  };
});

vi.mock("@/keyboard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/keyboard")>();
  return {
    ...actual,
    get hasSoftwareKeyboard() {
      return keyboardState.hasSoftwareKeyboard;
    },
  };
});

import { SearchInput } from "./combobox";

function noop() {}

function renderSearchInput(options: { hasSoftwareKeyboard: boolean; autoFocus: boolean }) {
  keyboardState.hasSoftwareKeyboard = options.hasSoftwareKeyboard;
  const { container } = render(
    <SearchInput placeholder="Search" onChangeText={noop} autoFocus={options.autoFocus} />,
  );
  const input = container.querySelector("input");
  if (!input) throw new Error("Expected SearchInput to render an input element");
  return input;
}

describe("Combobox SearchInput autoFocus (non-web)", () => {
  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("auto-focuses on mount and via delayed focus on non-web platforms without a software keyboard", () => {
    const input = renderSearchInput({ hasSoftwareKeyboard: false, autoFocus: true });
    expect(document.activeElement).toBe(input);

    input.blur();
    expect(document.activeElement).not.toBe(input);

    vi.runAllTimers();
    expect(document.activeElement).toBe(input);
  });

  it("does not auto-focus on platforms with a software keyboard", () => {
    const input = renderSearchInput({ hasSoftwareKeyboard: true, autoFocus: true });
    expect(document.activeElement).not.toBe(input);

    vi.runAllTimers();
    expect(document.activeElement).not.toBe(input);
  });

  it("does not auto-focus when autoFocus is false", () => {
    const input = renderSearchInput({ hasSoftwareKeyboard: false, autoFocus: false });
    expect(document.activeElement).not.toBe(input);

    vi.runAllTimers();
    expect(document.activeElement).not.toBe(input);
  });
});
