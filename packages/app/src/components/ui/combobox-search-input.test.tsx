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

describe("Combobox SearchInput autoFocus (non-web)", () => {
  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.useFakeTimers();
    keyboardState.hasSoftwareKeyboard = false;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("auto-focuses on non-web platforms without a software keyboard (GPUI desktop)", () => {
    keyboardState.hasSoftwareKeyboard = false;
    const { container } = render(
      <SearchInput placeholder="Search" onChangeText={noop} autoFocus />,
    );
    const input = container.querySelector("input");
    expect(input).not.toBeNull();

    vi.advanceTimersByTime(50);
    expect(document.activeElement).toBe(input);
  });

  it("does not auto-focus on platforms with a software keyboard", () => {
    keyboardState.hasSoftwareKeyboard = true;
    const { container } = render(
      <SearchInput placeholder="Search" onChangeText={noop} autoFocus />,
    );
    const input = container.querySelector("input");
    expect(input).not.toBeNull();

    vi.advanceTimersByTime(50);
    expect(document.activeElement).not.toBe(input);
  });

  it("does not auto-focus when autoFocus is false", () => {
    keyboardState.hasSoftwareKeyboard = false;
    const { container } = render(
      <SearchInput placeholder="Search" onChangeText={noop} autoFocus={false} />,
    );
    const input = container.querySelector("input");
    expect(input).not.toBeNull();

    vi.advanceTimersByTime(50);
    expect(document.activeElement).not.toBe(input);
  });
});
