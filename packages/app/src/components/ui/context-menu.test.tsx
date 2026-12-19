import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenuTrigger } from "./context-menu";

const captured = vi.hoisted(() => ({
  style: undefined as unknown,
  onContextMenu: undefined as ((event: unknown) => void) | undefined,
  onLongPress: undefined as ((event: unknown) => void) | undefined,
}));

const platform = vi.hoisted(() => ({ isWeb: true, finePointer: true }));

const menu = vi.hoisted(() => ({
  setAnchorRect: vi.fn(),
  setOpen: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  StatusBar: {},
}));

vi.mock("@/constants/platform", () => ({
  get isNative() {
    return !platform.isWeb;
  },
  get isWeb() {
    return platform.isWeb;
  },
}));

vi.mock("@/hooks/pointer-capabilities", () => ({
  usePointerCapabilities: () => ({ finePointer: platform.finePointer, touchScreen: false }),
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
    setAnchorRect: menu.setAnchorRect,
    setOpen: menu.setOpen,
    triggerRef: undefined,
  }),
}));

vi.mock("@/components/ui/press-highlight", () => ({
  PressHighlight: (props: {
    style?: unknown;
    onContextMenu?: (event: unknown) => void;
    onLongPress?: (event: unknown) => void;
  }) => {
    captured.style = props.style;
    captured.onContextMenu = props.onContextMenu;
    captured.onLongPress = props.onLongPress;
    return null;
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  platform.isWeb = true;
  platform.finePointer = true;
  menu.setAnchorRect.mockClear();
  menu.setOpen.mockClear();
});

function renderTrigger() {
  vi.stubGlobal("React", React);
  renderToStaticMarkup(<ContextMenuTrigger />);
}

describe("ContextMenuTrigger", () => {
  it("preserves a static trigger style for the native pressable", () => {
    vi.stubGlobal("React", React);
    const rowStyle = [{ borderRadius: 8 }, { backgroundColor: "#111" }];

    renderToStaticMarkup(<ContextMenuTrigger style={rowStyle} />);

    expect(captured.style).toBe(rowStyle);
  });

  it("opens at the click point on web and suppresses the browser menu", () => {
    const preventDefault = vi.fn();
    renderTrigger();

    captured.onContextMenu?.({ clientX: 40, clientY: 50, preventDefault });

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(menu.setAnchorRect).toHaveBeenCalledWith({ x: 40, y: 50, width: 0, height: 0 });
    expect(menu.setOpen).toHaveBeenCalledWith(true);
  });

  it("opens on a right click from a native desktop renderer", () => {
    platform.isWeb = false;
    renderTrigger();

    captured.onContextMenu?.({ nativeEvent: { pageX: 12, pageY: 34 } });

    expect(menu.setAnchorRect).toHaveBeenCalledWith({ x: 12, y: 34, width: 0, height: 0 });
    expect(menu.setOpen).toHaveBeenCalledTimes(1);
    expect(menu.setOpen).toHaveBeenCalledWith(true);
  });

  it("opens on long press without a right click on a touch device", () => {
    platform.isWeb = false;
    platform.finePointer = false;
    renderTrigger();

    captured.onLongPress?.({ nativeEvent: { pageX: 7, pageY: 9 } });

    expect(menu.setAnchorRect).toHaveBeenCalledWith({ x: 7, y: 9, width: 0, height: 0 });
    expect(menu.setOpen).toHaveBeenCalledTimes(1);
  });

  it("leaves a right click alone when the trigger is disabled", () => {
    platform.isWeb = false;
    const preventDefault = vi.fn();
    vi.stubGlobal("React", React);
    renderToStaticMarkup(<ContextMenuTrigger enabled={false} />);

    captured.onContextMenu?.({ nativeEvent: { pageX: 1, pageY: 2 }, preventDefault });

    expect(preventDefault).not.toHaveBeenCalled();
    expect(menu.setOpen).not.toHaveBeenCalled();
  });
});
