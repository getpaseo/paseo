import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { Pressable, Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

vi.mock("@/constants/platform", () => ({
  isWeb: true,
  isNative: false,
}));

vi.mock("@/constants/layout", () => ({
  useIsCompactFormFactor: () => false,
}));

vi.mock("@gorhom/portal", () => ({
  Portal: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@gorhom/bottom-sheet", () => ({
  useBottomSheetModalInternal: () => null,
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    View: "div",
  },
  FadeIn: {},
  FadeOut: {},
}));

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (styles: unknown) => styles,
  },
}));

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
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

function renderTrigger({
  childDisabled,
  onPress,
}: {
  childDisabled: boolean;
  onPress: () => void;
}): void {
  act(() => {
    root?.render(
      <Tooltip>
        <TooltipTrigger asChild>
          <Pressable disabled={childDisabled} onPress={onPress} testID="trigger">
            <Text>Send</Text>
          </Pressable>
        </TooltipTrigger>
      </Tooltip>,
    );
  });
}

function pressTrigger(): void {
  const trigger = container?.querySelector('[data-testid="trigger"]');
  expect(trigger).not.toBeNull();

  act(() => {
    trigger?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
}

describe("TooltipTrigger", () => {
  it("keeps an asChild trigger disabled when the child is disabled", () => {
    const onPress = vi.fn();

    renderTrigger({ childDisabled: true, onPress });
    pressTrigger();

    expect(onPress).not.toHaveBeenCalled();
  });

  it("keeps an asChild trigger interactive when the child is not disabled", () => {
    const onPress = vi.fn();

    renderTrigger({ childDisabled: false, onPress });
    pressTrigger();

    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

const TOUCH_POINTER_SOURCE = createNativePointerCapabilitiesSource();
const FINE_POINTER_SNAPSHOT = { finePointer: true, touchScreen: false };
const FINE_POINTER_SOURCE: PointerCapabilitiesSource = {
  getSnapshot: () => FINE_POINTER_SNAPSHOT,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => false,
};

function getAncestorComponentNames(element: Element): string[] {
  const fiberKey = Object.keys(element).find((key) => key.startsWith("__reactFiber$"));
  if (!fiberKey) {
    throw new Error("Expected React fiber on DOM element");
  }
  const names: string[] = [];
  let current = Reflect.get(element, fiberKey) as {
    type?: unknown;
    return?: unknown;
  } | null;
  while (current) {
    if (typeof current.type === "function") {
      names.push(current.type.name);
    }
    current = (current.return as typeof current) ?? null;
  }
  return names;
}

interface TestFiber {
  type?: unknown;
  child?: TestFiber | null;
  sibling?: TestFiber | null;
  return?: TestFiber | null;
}

function collectSubtreeComponentNames(rootElement: Element, rootName: string): string[] {
  const fiberKey = Object.keys(rootElement).find((key) => key.startsWith("__reactFiber$"));
  if (!fiberKey) {
    throw new Error("Expected React fiber on DOM element");
  }
  let target: TestFiber | null = Reflect.get(rootElement, fiberKey) as TestFiber | null;
  while (target && !(typeof target.type === "function" && target.type.name === rootName)) {
    target = target.return ?? null;
  }
  if (!target) {
    throw new Error(`Expected ancestor fiber named ${rootName}`);
  }
  const names: string[] = [];
  const stack: TestFiber[] = target.child ? [target.child] : [];
  while (stack.length > 0) {
    const fiber = stack.pop()!;
    if (typeof fiber.type === "function") {
      names.push(fiber.type.name);
    }
    if (fiber.sibling) stack.push(fiber.sibling);
    if (fiber.child) stack.push(fiber.child);
  }
  return names;
}

describe("Tooltip touch short-circuit", () => {
  it("skips mounting TooltipTrigger and TooltipContent internals on touch when enabledOnMobile is false", () => {
    const onPress = vi.fn();
    let contentMounts = 0;
    function ContentProbe() {
      React.useEffect(() => {
        contentMounts += 1;
      }, []);
      return <Text>Hint</Text>;
    }

    act(() => {
      root?.render(
        <PointerCapabilitiesProvider value={TOUCH_POINTER_SOURCE}>
          <Tooltip defaultOpen enabledOnMobile={false}>
            <TooltipTrigger asChild>
              <Pressable onPress={onPress} testID="trigger">
                <Text>Send</Text>
              </Pressable>
            </TooltipTrigger>
            <TooltipContent>
              <ContentProbe />
            </TooltipContent>
          </Tooltip>
        </PointerCapabilitiesProvider>,
      );
    });

    const trigger = container?.querySelector('[data-testid="trigger"]');
    expect(trigger).not.toBeNull();
    const subtreeNames = collectSubtreeComponentNames(trigger!, "Tooltip");
    expect(subtreeNames).not.toContain("TooltipTrigger");
    expect(subtreeNames).not.toContain("TooltipContent");
    expect(subtreeNames).not.toContain("EnabledTooltip");
    expect(contentMounts).toBe(0);

    pressTrigger();
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("preserves disabled on asChild TooltipTrigger when short-circuiting on touch", () => {
    const onPress = vi.fn();
    let contentMounts = 0;
    function ContentProbe() {
      React.useEffect(() => {
        contentMounts += 1;
      }, []);
      return <Text>Hint</Text>;
    }

    act(() => {
      root?.render(
        <PointerCapabilitiesProvider value={TOUCH_POINTER_SOURCE}>
          <Tooltip enabledOnMobile={false}>
            <TooltipTrigger asChild disabled>
              <Pressable onPress={onPress} testID="trigger">
                <Text>Send</Text>
              </Pressable>
            </TooltipTrigger>
            <TooltipContent>
              <ContentProbe />
            </TooltipContent>
          </Tooltip>
        </PointerCapabilitiesProvider>,
      );
    });

    expect(contentMounts).toBe(0);
    pressTrigger();
    expect(onPress).not.toHaveBeenCalled();
  });

  it("preserves non-asChild TooltipTrigger press behavior while skipping tooltip internals on touch", () => {
    const onPress = vi.fn();
    let contentMounts = 0;
    function ContentProbe() {
      React.useEffect(() => {
        contentMounts += 1;
      }, []);
      return <Text>Hint</Text>;
    }

    act(() => {
      root?.render(
        <PointerCapabilitiesProvider value={TOUCH_POINTER_SOURCE}>
          <Tooltip enabledOnMobile={false}>
            <TooltipTrigger onPress={onPress} testID="trigger">
              <Text>Send</Text>
            </TooltipTrigger>
            <TooltipContent>
              <ContentProbe />
            </TooltipContent>
          </Tooltip>
        </PointerCapabilitiesProvider>,
      );
    });

    const trigger = container?.querySelector('[data-testid="trigger"]');
    expect(trigger).not.toBeNull();
    const subtreeNames = collectSubtreeComponentNames(trigger!, "Tooltip");
    expect(subtreeNames).not.toContain("TooltipTrigger");
    expect(subtreeNames).not.toContain("TooltipContent");
    expect(subtreeNames).not.toContain("EnabledTooltip");
    expect(contentMounts).toBe(0);

    pressTrigger();
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it("keeps TooltipTrigger and TooltipContent mounted on touch when enabledOnMobile is true", () => {
    let contentMounts = 0;
    function ContentProbe() {
      React.useEffect(() => {
        contentMounts += 1;
      }, []);
      return <Text>Hint</Text>;
    }

    act(() => {
      root?.render(
        <PointerCapabilitiesProvider value={TOUCH_POINTER_SOURCE}>
          <Tooltip enabledOnMobile>
            <TooltipTrigger asChild>
              <Pressable testID="trigger">
                <Text>Send</Text>
              </Pressable>
            </TooltipTrigger>
            <TooltipContent>
              <ContentProbe />
            </TooltipContent>
          </Tooltip>
        </PointerCapabilitiesProvider>,
      );
    });

    const trigger = container?.querySelector('[data-testid="trigger"]');
    expect(trigger).not.toBeNull();
    const ancestors = getAncestorComponentNames(trigger!);
    const subtreeNames = collectSubtreeComponentNames(trigger!, "Tooltip");
    expect(ancestors).toContain("TooltipTrigger");
    expect(subtreeNames).toContain("TooltipContent");
    expect(contentMounts).toBe(0);
  });

  it("keeps TooltipTrigger and TooltipContent mounted for a fine pointer even when enabledOnMobile is false", () => {
    let contentMounts = 0;
    function ContentProbe() {
      React.useEffect(() => {
        contentMounts += 1;
      }, []);
      return <Text>Hint</Text>;
    }

    act(() => {
      root?.render(
        <PointerCapabilitiesProvider value={FINE_POINTER_SOURCE}>
          <Tooltip enabledOnMobile={false}>
            <TooltipTrigger asChild>
              <Pressable testID="trigger">
                <Text>Send</Text>
              </Pressable>
            </TooltipTrigger>
            <TooltipContent>
              <ContentProbe />
            </TooltipContent>
          </Tooltip>
        </PointerCapabilitiesProvider>,
      );
    });

    const trigger = container?.querySelector('[data-testid="trigger"]');
    expect(trigger).not.toBeNull();
    const ancestors = getAncestorComponentNames(trigger!);
    const subtreeNames = collectSubtreeComponentNames(trigger!, "Tooltip");
    expect(ancestors).toContain("TooltipTrigger");
    expect(subtreeNames).toContain("TooltipContent");
    expect(contentMounts).toBe(0);
  });
});
