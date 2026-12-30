import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenuTrigger } from "./context-menu";

const captured = vi.hoisted(() => ({
  style: undefined as unknown,
  onLongPress: undefined as unknown,
  finePointer: true,
  isWeb: true,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  StatusBar: {},
}));

vi.mock("@/constants/platform", () => ({
  get isNative() {
    return !captured.isWeb;
  },
  get isWeb() {
    return captured.isWeb;
  },
}));

vi.mock("@/hooks/pointer-capabilities", () => ({
  usePointerCapabilities: () => ({
    finePointer: captured.finePointer,
    touchScreen: !captured.finePointer,
  }),
}));

vi.mock("@/components/ui/menu", () => ({
  MenuHint: () => null,
  MenuItem: () => null,
  MenuLabel: () => null,
  MenuRoot: () => null,
  MenuSeparator: () => null,
  MenuSurface: () => null,
  useMenuContext: () => ({
    open: false,
    setAnchorRect: vi.fn(),
    setOpen: vi.fn(),
    triggerRef: undefined,
  }),
}));

vi.mock("@/components/ui/press-highlight", () => ({
  PressHighlight: (props: { style?: unknown; onLongPress?: unknown }) => {
    captured.style = props.style;
    captured.onLongPress = props.onLongPress;
    return null;
  },
}));

afterEach(() => {
  captured.style = undefined;
  captured.onLongPress = undefined;
  captured.finePointer = true;
  captured.isWeb = true;
  vi.unstubAllGlobals();
});

describe("ContextMenuTrigger", () => {
  it("preserves a static trigger style for the native pressable", () => {
    vi.stubGlobal("React", React);
    const rowStyle = [{ borderRadius: 8 }, { backgroundColor: "#111" }];

    renderToStaticMarkup(<ContextMenuTrigger style={rowStyle} />);

    expect(captured.style).toBe(rowStyle);
  });

  it("does not hijack held left-clicks with a long-press menu on fine-pointer desktop native", () => {
    vi.stubGlobal("React", React);
    captured.isWeb = false;
    captured.finePointer = true;
    const callerLongPress = vi.fn();

    renderToStaticMarkup(<ContextMenuTrigger />);
    expect(captured.onLongPress).toBeUndefined();

    renderToStaticMarkup(<ContextMenuTrigger onLongPress={callerLongPress} />);
    expect(captured.onLongPress).toBe(callerLongPress);
  });

  it("preserves caller-only long presses on coarse-pointer web", () => {
    vi.stubGlobal("React", React);
    captured.isWeb = true;
    captured.finePointer = false;
    const callerLongPress = vi.fn();

    renderToStaticMarkup(<ContextMenuTrigger />);
    expect(captured.onLongPress).toBeUndefined();

    renderToStaticMarkup(<ContextMenuTrigger onLongPress={callerLongPress} />);
    expect(captured.onLongPress).toBe(callerLongPress);
  });

  it("attaches long-press menu opening on touch-only platforms", () => {
    vi.stubGlobal("React", React);
    captured.isWeb = false;
    captured.finePointer = false;
    const callerLongPress = vi.fn();

    renderToStaticMarkup(<ContextMenuTrigger onLongPress={callerLongPress} />);
    expect(typeof captured.onLongPress).toBe("function");
    expect(captured.onLongPress).not.toBe(callerLongPress);
  });
});
