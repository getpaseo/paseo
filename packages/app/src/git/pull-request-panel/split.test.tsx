// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import * as Reanimated from "react-native-reanimated";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PullRequestPaneSplit } from "./split";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface DeferredSharedValue<T> {
  value: T;
  get(): T;
  set(value: T | ((prev: T) => T)): void;
  addListener(): void;
  removeListener(): void;
  modify(modifier?: (value: T) => T): void;
}

function createDeferredSharedValue<T>(
  initial: T,
  pendingUiWrites: Array<() => void>,
): DeferredSharedValue<T> {
  let committed = initial;
  const enqueue = (next: T) => {
    pendingUiWrites.push(() => {
      committed = next;
    });
  };
  return {
    get value() {
      return committed;
    },
    set value(next: T) {
      enqueue(next);
    },
    get() {
      return committed;
    },
    set(next) {
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(committed) : next;
      enqueue(resolved);
    },
    addListener() {},
    removeListener() {},
    modify(modifier) {
      if (modifier) {
        enqueue(modifier(committed));
      }
    },
  };
}

function findReactPropHandler(
  el: Element,
  propName: string,
): ((...args: unknown[]) => void) | undefined {
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  if (propsKey) {
    const direct = (el as unknown as Record<string, Record<string, unknown>>)[propsKey]?.[propName];
    if (typeof direct === "function") return direct as (...args: unknown[]) => void;
  }
  const fiberKey = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  if (!fiberKey) return undefined;
  let cursor = (
    el as unknown as Record<string, { memoizedProps?: Record<string, unknown>; return?: unknown }>
  )[fiberKey] as { memoizedProps?: Record<string, unknown>; return?: unknown } | undefined;
  for (let i = 0; i < 6 && cursor; i++) {
    const fn = cursor.memoizedProps?.[propName];
    if (typeof fn === "function") return fn as (...args: unknown[]) => void;
    cursor = cursor.return as typeof cursor;
  }
  return undefined;
}

const NO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});

describe("PullRequestPaneSplit with async native SharedValue writes", () => {
  it("computes short-content separator start sizes and post-resize shares without reading stale SharedValues", () => {
    const pendingUiWrites: Array<() => void> = [];
    const createdValues: Array<DeferredSharedValue<unknown>> = [];
    const flushUiWrites = () => {
      while (pendingUiWrites.length > 0) {
        pendingUiWrites.shift()?.();
      }
    };

    // Reanimated 4 native/GPUI (`USE_SYNCHRONIZABLE_FOR_MUTABLES = true`) enqueues JS writes to a
    // SharedValue onto the UI thread via `scheduleOnUI`, so a synchronous `.value` read on the next
    // line still returns the previous value until the UI frame runs.
    vi.spyOn(Reanimated, "useSharedValue").mockImplementation((<T,>(initial: T) => {
      const ref = React.useRef<DeferredSharedValue<T> | null>(null);
      if (!ref.current) {
        ref.current = createDeferredSharedValue(initial, pendingUiWrites);
        createdValues.push(ref.current as DeferredSharedValue<unknown>);
      }
      return ref.current as unknown as Reanimated.SharedValue<T>;
    }) as typeof Reanimated.useSharedValue);

    act(() => {
      root.render(
        <SafeAreaInsetsContext.Provider value={NO_INSETS}>
          <PullRequestPaneSplit activityOpen>
            <View>
              <Text>overview</Text>
            </View>
            <View>
              <Text>Activity</Text>
            </View>
            <View>
              <Text>timeline</Text>
            </View>
          </PullRequestPaneSplit>
        </SafeAreaInsetsContext.Provider>,
      );
    });

    // Order of useSharedValue calls in PullRequestPaneSplit:
    // [0] splitHeight (0), [1] drawnShare (0.5), [2] separatorSizes ([0.5, 0.5]).
    const splitHeightSv = createdValues[0] as DeferredSharedValue<number>;
    const drawnShareSv = createdValues[1] as DeferredSharedValue<number>;
    const separatorSizesSv = createdValues[2] as DeferredSharedValue<number[]>;
    expect(splitHeightSv.value).toBe(0);
    expect(drawnShareSv.value).toBe(0.5);
    expect(separatorSizesSv.value).toEqual([0.5, 0.5]);

    const overviewDom = container.querySelector('[data-testid="pr-pane-overview"]')!;
    const splitDom = overviewDom.parentElement!;
    const onSplitLayout = findReactPropHandler(splitDom, "onLayout")!;
    const onOverviewLayout = findReactPropHandler(overviewDom, "onLayout")!;
    const onContentSizeChange = findReactPropHandler(overviewDom, "onContentSizeChange")!;
    expect(onSplitLayout).toBeTypeOf("function");
    expect(onOverviewLayout).toBeTypeOf("function");
    expect(onContentSizeChange).toBeTypeOf("function");

    // 1. Short overview content (120px in a 600px pane): both onLayout callbacks fire on JS before
    // the UI thread drains any pending SharedValue writes.
    act(() => {
      onSplitLayout({ nativeEvent: { layout: { width: 400, height: 600, x: 0, y: 0 } } });
      onOverviewLayout({ nativeEvent: { layout: { width: 400, height: 120, x: 0, y: 0 } } });
      onContentSizeChange(400, 120);
    });
    flushUiWrites();
    expect(splitHeightSv.value).toBe(600);
    expect(separatorSizesSv.value[0]).toBeCloseTo(0.2, 6);
    expect(separatorSizesSv.value[1]).toBeCloseTo(0.8, 6);

    // 2. Container shrinks vertically from 600px to 400px while short overview stays 120px.
    // Even before the UI thread processes `splitHeight.value = 400`, `separatorSizes` must divide
    // by the new 400px height (0.3), not the stale 600px SharedValue (0.2).
    act(() => {
      onSplitLayout({ nativeEvent: { layout: { width: 400, height: 400, x: 0, y: 0 } } });
    });
    flushUiWrites();
    expect(splitHeightSv.value).toBe(400);
    expect(separatorSizesSv.value[0]).toBeCloseTo(0.3, 6);
    expect(separatorSizesSv.value[1]).toBeCloseTo(0.7, 6);
  });
});
