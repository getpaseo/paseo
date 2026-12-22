/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import React from "react";
import type { LayoutChangeEvent } from "react-native";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createWidthMemory, useRememberedWidths, type WidthMemory } from "./use-remembered-widths";

const CAPACITY = 64;

function mount(memory: WidthMemory<number>, key: string) {
  return renderHook(() => useRememberedWidths(memory, key));
}

function measure(memory: WidthMemory<number>, key: string, width: number) {
  const view = mount(memory, key);
  act(() => view.result.current.setContent(() => width));
  view.unmount();
}

/** What a mount of `key` has on its first frame. */
function recall(memory: WidthMemory<number>, key: string) {
  const view = mount(memory, key);
  const { content } = view.result.current;
  view.unmount();
  return content;
}

function filledMemory() {
  const memory = createWidthMemory<number>();
  for (let index = 0; index < CAPACITY; index += 1) measure(memory, `key ${index}`, index + 1);
  return memory;
}

const measuredNinety = () => 90;

function layoutOfWidth(width: number) {
  return { nativeEvent: { layout: { x: 0, y: 0, width, height: 20 } } } as LayoutChangeEvent;
}

describe("useRememberedWidths", () => {
  it("keeps the box width when the key changes, and drops the content's", () => {
    const memory = createWidthMemory<number>();
    const view = renderHook(({ key }) => useRememberedWidths(memory, key), {
      initialProps: { key: "first" },
    });
    act(() => view.result.current.onBoxLayout(layoutOfWidth(200)));
    act(() => view.result.current.setContent(measuredNinety));

    view.rerender({ key: "second" });

    expect(view.result.current.box).toBe(200);
    expect(view.result.current.content).toBeUndefined();
  });

  it("measures a remembered key again when it replaces another in place", () => {
    const memory = createWidthMemory<number>();
    measure(memory, "seen before", 90);
    const view = renderHook(({ key }) => useRememberedWidths(memory, key), {
      initialProps: { key: "first" },
    });

    view.rerender({ key: "seen before" });

    expect(view.result.current.content).toBeUndefined();
  });

  it("keeps the box width when a hidden tab reports zero", () => {
    const memory = createWidthMemory<number>();
    const view = mount(memory, "in a tab");
    act(() => view.result.current.onBoxLayout(layoutOfWidth(200)));

    act(() => view.result.current.onBoxLayout(layoutOfWidth(0)));

    expect(view.result.current.box).toBe(200);
    view.unmount();
    expect(mount(memory, "in a tab").result.current.box).toBe(200);
  });

  it("does not render again when layout reports the widths it remembers", () => {
    const memory = createWidthMemory<number>();
    let renders = 0;
    const mountCounted = () =>
      renderHook(() => {
        renders += 1;
        return useRememberedWidths(memory, "seen before");
      });
    const reportLayout = (view: ReturnType<typeof mountCounted>) =>
      act(() => {
        view.result.current.onBoxLayout(layoutOfWidth(200));
        view.result.current.setContent(measuredNinety);
      });
    const first = mountCounted();
    reportLayout(first);
    first.unmount();

    renders = 0;
    const second = mountCounted();
    reportLayout(second);

    expect(second.result.current).toMatchObject({ box: 200, content: 90 });
    expect(renders).toBe(1);
  });

  it("forgets the least recently drawn key, not the first one written", () => {
    const memory = filledMemory();

    recall(memory, "key 0");
    measure(memory, "one more", 1);

    expect(recall(memory, "key 0")).toBe(1);
    expect(recall(memory, "key 1")).toBeUndefined();
  });

  it("does not count a render that never commits as drawn", () => {
    const memory = filledMemory();
    function Discarded() {
      useRememberedWidths(memory, "key 0");
      return null;
    }

    renderToString(<Discarded />);
    measure(memory, "one more", 1);

    expect(recall(memory, "key 0")).toBeUndefined();
  });
});
