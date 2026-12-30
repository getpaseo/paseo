import React, { act, forwardRef, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { Dimensions, Text, type EmitterSubscription } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PointerCapabilitiesProvider } from "@/hooks/pointer-capabilities";
import { FINE_POINTER_SOURCE } from "@/test/toolbar-chrome";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

const mockPortalHostOrigin = { x: 10, y: 20, width: 1200, height: 800 };
const ANCHOR_RECT = { x: 120, y: 240, width: 64, height: 18 };

const mockIsCompactRef = vi.hoisted(() => ({ current: false }));
const mockRestoringOverlayFocus = vi.hoisted(() => ({ current: false }));

vi.mock("./tooltip-focus", async () => {
  const { evaluateGpuiTooltipFocus } = await import("./tooltip-focus.gpui");
  const { focusCameFromKeyboard } = await import("./focus-origin.gpui");
  return {
    shouldOpenTooltipOnFocus: (event: unknown) =>
      evaluateGpuiTooltipFocus(event, {
        isRestoringOverlayFocus: () => mockRestoringOverlayFocus.current,
        focusCameFromKeyboard,
      }),
  };
});

vi.mock("./anchor-move-listener", async () => {
  const actual = await import("./anchor-move-listener.gpui");
  return actual;
});

vi.mock("@/constants/platform", () => ({
  isWeb: false,
  isNative: true,
}));

vi.mock("@/constants/layout", () => ({
  useIsCompactFormFactor: () => mockIsCompactRef.current,
}));

vi.mock("@/components/ui/modal", () => ({
  Modal: ({ visible, children }: { visible?: boolean; children?: React.ReactNode }) =>
    visible ? <div data-testid="unexpected-modal">{children}</div> : null,
}));

vi.mock("@gorhom/portal", () => ({
  Portal: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="tooltip-portal">{children}</div>
  ),
}));

vi.mock("@/components/ui/floating-panel-portal", () => ({
  useFloatingPanelPortalHostName: () => "default",
  measureFloatingPanelPortalHost: vi.fn(async () => mockPortalHostOrigin),
}));

vi.mock("@/components/ui/floating", () => ({
  FloatingSurface: ({
    children,
    onLayout,
    frameStyle,
    testID,
  }: {
    children?: React.ReactNode;
    onLayout?: (e: { nativeEvent: { layout: { width: number; height: number } } }) => void;
    frameStyle?: unknown;
    testID?: string;
  }) => {
    React.useEffect(() => {
      onLayout?.({ nativeEvent: { layout: { width: 140, height: 28 } } });
    }, [onLayout]);
    const flattened: Record<string, unknown> = {};
    for (const item of Array.isArray(frameStyle) ? frameStyle : [frameStyle]) {
      if (item && typeof item === "object") Object.assign(flattened, item);
    }
    return (
      <div
        data-testid={testID ?? "floating-surface"}
        data-left={String(flattened.left ?? "")}
        data-bottom={String(flattened.bottom ?? "")}
        data-top={String(flattened.top ?? "")}
      >
        {children}
      </div>
    );
  },
}));

type PointerHandler = (event: unknown) => void;
type HoverHandler = (event: unknown) => void;

interface NativeTriggerHandle {
  pointerEnter: () => void;
  pointerLeave: () => void;
}

function useForwardedRef(
  ref: React.ForwardedRef<HTMLButtonElement>,
  measureRect?: () => { x: number; y: number; width: number; height: number },
) {
  return useCallback(
    (node: HTMLButtonElement | null) => {
      if (node && measureRect) {
        Object.assign(node, {
          measureInWindow: (cb: (x: number, y: number, w: number, h: number) => void) => {
            const rect = measureRect();
            cb(rect.x, rect.y, rect.width, rect.height);
          },
        });
      }
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [measureRect, ref],
  );
}

// Mirrors GPUI View/Text: dispatches W3C pointer events and ignores Pressable's onHoverIn/Out.
function createPointerOnlyTrigger(name: string) {
  let latest: { onPointerEnter?: PointerHandler; onPointerLeave?: PointerHandler } = {};
  const Component = forwardRef<
    HTMLButtonElement,
    {
      onPointerEnter?: PointerHandler;
      onPointerLeave?: PointerHandler;
      children?: React.ReactNode;
    }
  >(function PointerOnlyTrigger(props, ref) {
    latest = {
      onPointerEnter: props.onPointerEnter,
      onPointerLeave: props.onPointerLeave,
    };
    const setRef = useForwardedRef(ref);
    return (
      <button type="button" data-testid={name} ref={setRef}>
        {props.children}
      </button>
    );
  });
  const handle: NativeTriggerHandle = {
    pointerEnter: () => {
      act(() => {
        latest.onPointerEnter?.({ nativeEvent: { clientX: 12, clientY: 22 } });
      });
    },
    pointerLeave: () => {
      act(() => {
        latest.onPointerLeave?.({ nativeEvent: { clientX: 0, clientY: 0 } });
      });
    },
  };
  return { Component, handle };
}

// Mirrors rn-gpui's Pressable.desktop.js: a single pointer enter/leave calls
// onPointerEnter/Leave AND onHoverIn/Out, and focus events carry focusVisible.
function createDesktopPressableTrigger(name: string) {
  let rect = { x: 100, y: 200, width: 80, height: 32 };
  let latest: {
    onPointerEnter?: PointerHandler;
    onPointerLeave?: PointerHandler;
    onHoverIn?: HoverHandler;
    onHoverOut?: HoverHandler;
    onFocus?: PointerHandler;
    onBlur?: PointerHandler;
    onPress?: PointerHandler;
  } = {};
  const measureRect = () => rect;
  const Component = forwardRef<
    HTMLButtonElement,
    {
      onPointerEnter?: PointerHandler;
      onPointerLeave?: PointerHandler;
      onHoverIn?: HoverHandler;
      onHoverOut?: HoverHandler;
      onFocus?: PointerHandler;
      onBlur?: PointerHandler;
      onPress?: PointerHandler;
      children?: React.ReactNode;
    }
  >(function DesktopPressableTrigger(props, ref) {
    latest = {
      onPointerEnter: props.onPointerEnter,
      onPointerLeave: props.onPointerLeave,
      onHoverIn: props.onHoverIn,
      onHoverOut: props.onHoverOut,
      onFocus: props.onFocus,
      onBlur: props.onBlur,
      onPress: props.onPress,
    };
    const setRef = useForwardedRef(ref, measureRect);
    return (
      <button type="button" data-testid={name} ref={setRef}>
        {props.children}
      </button>
    );
  });
  const handle = {
    setRect: (next: { x: number; y: number; width: number; height: number }) => {
      rect = next;
    },
    pointerEnter: () => {
      const event = { nativeEvent: { clientX: 12, clientY: 22 } };
      act(() => {
        latest.onPointerEnter?.(event);
        latest.onHoverIn?.(event);
      });
    },
    pointerLeave: () => {
      const event = { nativeEvent: { clientX: 0, clientY: 0 } };
      act(() => {
        latest.onPointerLeave?.(event);
        latest.onHoverOut?.(event);
      });
    },
    focus: (focusVisible: boolean) => {
      act(() => {
        latest.onFocus?.({ nativeEvent: { focusVisible } });
      });
    },
    blur: () => {
      act(() => {
        latest.onBlur?.({ nativeEvent: {} });
      });
    },
    press: () => {
      act(() => {
        latest.onPress?.({ nativeEvent: {} });
      });
    },
  };
  return { Component, handle };
}

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  mockIsCompactRef.current = false;
  mockRestoringOverlayFocus.current = false;
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("Node", dom.window.Node);
  vi.stubGlobal("navigator", dom.window.navigator);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
  }
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

function renderTooltip(node: React.ReactElement): void {
  act(() => {
    root?.render(
      <PointerCapabilitiesProvider value={FINE_POINTER_SOURCE}>{node}</PointerCapabilitiesProvider>,
    );
  });
}

describe("TooltipTrigger on native desktop (GPUI)", () => {
  it("opens and closes on pointer enter/leave when asChild wraps a non-Pressable View/Text", () => {
    const viewLike = createPointerOnlyTrigger("view-trigger");
    const onOpenChange = vi.fn();

    renderTooltip(
      <Tooltip delayDuration={0} onOpenChange={onOpenChange}>
        <TooltipTrigger asChild>
          <viewLike.Component>
            <Text>Help</Text>
          </viewLike.Component>
        </TooltipTrigger>
      </Tooltip>,
    );

    viewLike.handle.pointerEnter();
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);

    viewLike.handle.pointerLeave();
    expect(onOpenChange).toHaveBeenCalledTimes(2);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("fires each callback once when asChild wraps a desktop Pressable that emits both pointer and hover events", () => {
    const pressable = createDesktopPressableTrigger("pressable-trigger");
    const onOpenChange = vi.fn();
    const triggerHoverIn = vi.fn();
    const triggerHoverOut = vi.fn();
    const childHoverIn = vi.fn();
    const childHoverOut = vi.fn();
    const childPointerEnter = vi.fn();
    const childPointerLeave = vi.fn();

    renderTooltip(
      <Tooltip delayDuration={0} onOpenChange={onOpenChange}>
        <TooltipTrigger asChild onHoverIn={triggerHoverIn} onHoverOut={triggerHoverOut}>
          <pressable.Component
            onHoverIn={childHoverIn}
            onHoverOut={childHoverOut}
            onPointerEnter={childPointerEnter}
            onPointerLeave={childPointerLeave}
          >
            <Text>Settings</Text>
          </pressable.Component>
        </TooltipTrigger>
      </Tooltip>,
    );

    pressable.handle.pointerEnter();
    expect(childPointerEnter).toHaveBeenCalledTimes(1);
    expect(childHoverIn).toHaveBeenCalledTimes(1);
    expect(triggerHoverIn).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);

    pressable.handle.pointerLeave();
    expect(childPointerLeave).toHaveBeenCalledTimes(1);
    expect(childHoverOut).toHaveBeenCalledTimes(1);
    expect(triggerHoverOut).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledTimes(2);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("renders a triggerless anchorRect tooltip in a non-modal portal in compact layout", async () => {
    mockIsCompactRef.current = true;
    const dimensionsSpy = vi.spyOn(Dimensions, "get").mockReturnValue({
      width: 1280,
      height: 800,
      scale: 2,
      fontScale: 1,
    });
    try {
      renderTooltip(
        <Tooltip open anchorRect={ANCHOR_RECT}>
          <TooltipContent side="top" align="start" offset={6} testID="anchored-tooltip">
            <Text>https://paseo.sh/docs</Text>
          </TooltipContent>
        </Tooltip>,
      );

      await expect
        .poll(() => {
          const surface = container?.querySelector('[data-testid="anchored-tooltip"]');
          return (surface?.parentElement as HTMLElement | null)?.style.height;
        })
        .toBe("214px");

      expect(container?.querySelector('[data-testid="unexpected-modal"]')).toBeNull();
      expect(container?.querySelector('[data-testid="tooltip-portal"]')).not.toBeNull();
      const surface = container?.querySelector('[data-testid="anchored-tooltip"]');
      expect(surface).not.toBeNull();
      // side="top", align="start", offset=6, layerOrigin=(10, 20):
      // surface left = 120 - 10 = 110, anchored bottom = 0 inside a holder ending at
      // bottomEdge = (240 - 6) - 20 = 214px.
      expect(surface?.getAttribute("data-left")).toBe("110");
      expect(surface?.getAttribute("data-bottom")).toBe("0");

      renderTooltip(
        <Tooltip open={false} anchorRect={ANCHOR_RECT}>
          <TooltipContent side="top" align="start" offset={6} testID="anchored-tooltip">
            <Text>https://paseo.sh/docs</Text>
          </TooltipContent>
        </Tooltip>,
      );

      expect(container?.querySelector('[data-testid="tooltip-portal"]')).toBeNull();
      expect(container?.querySelector('[data-testid="anchored-tooltip"]')).toBeNull();
    } finally {
      dimensionsSpy.mockRestore();
    }
  });

  it("opens on focusVisible keyboard focus, ignores pointer focus, stays open on hover-out, and dismisses on blur or window resize", () => {
    const pressable = createDesktopPressableTrigger("focus-trigger");
    const onOpenChange = vi.fn();
    let dimensionListener: (() => void) | null = null;
    const dimensionsSpy = vi.spyOn(Dimensions, "addEventListener").mockImplementation((_t, fn) => {
      dimensionListener = fn as () => void;
      return { remove: vi.fn() } as unknown as EmitterSubscription;
    });

    let rafId = 1;
    const rafCallbacks = new Map<number, () => void>();
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      const id = rafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      rafCallbacks.delete(id);
    });
    const flushFrame = () => {
      const pending = [...rafCallbacks.values()];
      rafCallbacks.clear();
      act(() => {
        for (const cb of pending) cb();
      });
    };

    try {
      renderTooltip(
        <Tooltip delayDuration={0} onOpenChange={onOpenChange}>
          <TooltipTrigger asChild>
            <pressable.Component>
              <Text>Focus target</Text>
            </pressable.Component>
          </TooltipTrigger>
          <TooltipContent testID="focus-tooltip">
            <Text>Keyboard tip</Text>
          </TooltipContent>
        </Tooltip>,
      );

      // Pointer focus must not open the tooltip.
      pressable.handle.focus(false);
      expect(onOpenChange).not.toHaveBeenCalled();

      // Programmatic focus restoration must not open the tooltip.
      mockRestoringOverlayFocus.current = true;
      pressable.handle.focus(true);
      expect(onOpenChange).not.toHaveBeenCalled();
      mockRestoringOverlayFocus.current = false;

      // Keyboard focus opens the tooltip.
      pressable.handle.focus(true);
      expect(onOpenChange).toHaveBeenLastCalledWith(true);

      // Hovering out while keyboard-focused keeps it open; blur dismisses it.
      pressable.handle.pointerLeave();
      expect(onOpenChange).toHaveBeenCalledTimes(1);

      pressable.handle.blur();
      expect(onOpenChange).toHaveBeenLastCalledWith(false);

      // Scrolling the trigger (anchor origin moves > 1px) dismisses an open tooltip.
      pressable.handle.focus(true);
      expect(onOpenChange).toHaveBeenLastCalledWith(true);
      flushFrame(); // establish baseline rect
      pressable.handle.setRect({ x: 100, y: 180, width: 80, height: 32 });
      flushFrame();
      expect(onOpenChange).toHaveBeenLastCalledWith(false);

      // Window resize dismisses an open tooltip.
      pressable.handle.focus(true);
      expect(onOpenChange).toHaveBeenLastCalledWith(true);
      expect(dimensionListener).not.toBeNull();
      act(() => {
        dimensionListener?.();
      });
      expect(onOpenChange).toHaveBeenLastCalledWith(false);

      // After scroll/resize dismissal, a subsequent hover still closes cleanly on hover-out.
      onOpenChange.mockClear();
      pressable.handle.pointerEnter();
      expect(onOpenChange).toHaveBeenLastCalledWith(true);
      pressable.handle.pointerLeave();
      expect(onOpenChange).toHaveBeenLastCalledWith(false);
    } finally {
      vi.stubGlobal("requestAnimationFrame", prevRaf);
      vi.stubGlobal("cancelAnimationFrame", prevCancelRaf);
      dimensionsSpy.mockRestore();
    }
  });
});
