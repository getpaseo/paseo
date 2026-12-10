import { act, renderHook } from "@testing-library/react";
import type { ScrollView } from "react-native";
import { describe, expect, it } from "vitest";
import * as nativeWheelScroll from "@/screens/workspace/workspace-tabs-scroll.native";
import * as webWheelScroll from "@/screens/workspace/workspace-tabs-scroll.web";

const { useWorkspaceTabsScroll } = webWheelScroll;

interface WheelHookProps {
  enabled: boolean;
}

function createScrollableStrip(): HTMLDivElement {
  const strip = document.createElement("div");
  strip.style.width = "800px";
  strip.style.height = "20px";
  strip.style.overflow = "scroll";
  const content = document.createElement("div");
  content.style.width = "1600px";
  content.style.height = "1px";
  strip.append(content);
  Object.defineProperties(strip, {
    clientWidth: { configurable: true, value: 800 },
    scrollWidth: { configurable: true, value: 1600 },
  });
  document.body.append(strip);
  return strip;
}

function recordWheelListener(strip: HTMLDivElement): () => number {
  const originalAddEventListener = strip.addEventListener.bind(strip);
  const originalRemoveEventListener = strip.removeEventListener.bind(strip);
  let added = 0;
  let removed = 0;
  strip.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === "wheel") added += 1;
    originalAddEventListener(type, listener, options);
  }) as typeof strip.addEventListener;
  strip.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === "wheel") removed += 1;
    originalRemoveEventListener(type, listener, options);
  }) as typeof strip.removeEventListener;
  return () => added - removed;
}

async function attachStripToHook(
  strip: HTMLDivElement,
  enabled = true,
  refValue: unknown = strip,
): Promise<{ rerender: (props: WheelHookProps) => void; unmount: () => void }> {
  const hook = renderHook(({ enabled: isEnabled }) => useWorkspaceTabsScroll(isEnabled, null), {
    initialProps: { enabled: false },
  });
  (hook.result.current as { current: ScrollView | null }).current = refValue as ScrollView;
  await act(async () => {
    hook.rerender({ enabled });
  });
  expect(hook.result.current.current).toBe(refValue);
  return hook;
}

interface TabColumn {
  column: HTMLDivElement;
  tabs: HTMLDivElement[];
}

/** Ten 40px tabs stacked in a 100px column, so most of them start out of view. */
function createTabColumn(): TabColumn {
  const column = document.createElement("div");
  column.style.width = "200px";
  column.style.height = "100px";
  column.style.overflowY = "scroll";
  const tabs = Array.from({ length: 10 }, () => {
    const tab = document.createElement("div");
    tab.style.height = "40px";
    column.append(tab);
    return tab;
  });
  document.body.append(column);
  return { column, tabs };
}

function selectTab(tabs: HTMLDivElement[], selectedIndex: number): void {
  for (const [index, tab] of tabs.entries()) {
    tab.setAttribute("aria-selected", String(index === selectedIndex));
  }
}

function wheel(deltaY: number, options: Partial<WheelEventInit> = {}): WheelEvent {
  return new WheelEvent("wheel", { cancelable: true, deltaY, ...options });
}

describe("useWorkspaceTabsScroll", () => {
  it("exposes the hook as the platform module interface", () => {
    expect(Object.keys(webWheelScroll)).toEqual(["useWorkspaceTabsScroll"]);
    expect(Object.keys(nativeWheelScroll)).toEqual(["useWorkspaceTabsScroll"]);
  });

  it("pans a vertical wheel and prevents the browser default", async () => {
    const strip = createScrollableStrip();
    const activeListeners = recordWheelListener(strip);
    const scrollViewHandle = { getScrollableNode: () => strip };
    const hook = await attachStripToHook(strip, true, scrollViewHandle);
    expect(activeListeners()).toBe(1);
    const event = wheel(120);

    expect(strip.scrollWidth).toBe(1600);
    expect(strip.clientWidth).toBe(800);
    expect(event.deltaY).toBe(120);
    strip.dispatchEvent(event);

    expect(strip.scrollLeft).toBe(120);
    expect(event.defaultPrevented).toBe(true);
    hook.unmount();
    expect(activeListeners()).toBe(0);
    strip.remove();
  });

  it("keeps horizontal and modifier gestures with the browser", async () => {
    const strip = createScrollableStrip();
    const hook = await attachStripToHook(strip);
    const horizontal = wheel(120, { deltaX: 20 });
    const shifted = wheel(120, { shiftKey: true });
    const zoom = wheel(120, { ctrlKey: true });

    strip.dispatchEvent(horizontal);
    strip.dispatchEvent(shifted);
    strip.dispatchEvent(zoom);

    expect(strip.scrollLeft).toBe(0);
    expect(horizontal.defaultPrevented).toBe(false);
    expect(shifted.defaultPrevented).toBe(false);
    expect(zoom.defaultPrevented).toBe(false);
    hook.unmount();
    strip.remove();
  });

  it("removes the listener when disabled or unmounted", async () => {
    const strip = createScrollableStrip();
    const hook = await attachStripToHook(strip);

    await act(async () => {
      hook.rerender({ enabled: false });
    });
    strip.dispatchEvent(wheel(120));
    expect(strip.scrollLeft).toBe(0);

    hook.unmount();
    strip.dispatchEvent(wheel(120));
    expect(strip.scrollLeft).toBe(0);
    strip.remove();
  });

  it("reveals the selected tab of a column above or below what it shows", async () => {
    const { column, tabs } = createTabColumn();
    const hook = renderHook(({ activeTabKey }) => useWorkspaceTabsScroll(true, activeTabKey), {
      initialProps: { activeTabKey: null as string | null },
    });
    (hook.result.current as { current: ScrollView | null }).current =
      column as unknown as ScrollView;

    selectTab(tabs, 8);
    await act(async () => {
      hook.rerender({ activeTabKey: "tab-8" });
    });
    // Tab 8 ends 360px down a column that shows 100px.
    expect(column.scrollTop).toBe(260);

    selectTab(tabs, 1);
    await act(async () => {
      hook.rerender({ activeTabKey: "tab-1" });
    });
    expect(column.scrollTop).toBe(40);
    expect(column.scrollLeft).toBe(0);

    hook.unmount();
    column.remove();
  });

  it("leaves the wheel to the browser on a column, which scrolls along its own axis", async () => {
    const { column } = createTabColumn();
    const hook = await attachStripToHook(column);
    const event = wheel(120);

    column.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(column.scrollLeft).toBe(0);
    hook.unmount();
    column.remove();
  });

  it("normalizes line and page wheel deltas through the public hook", async () => {
    const strip = createScrollableStrip();
    const hook = await attachStripToHook(strip);

    strip.dispatchEvent(wheel(3, { deltaMode: 1 }));
    expect(strip.scrollLeft).toBe(48);
    strip.dispatchEvent(wheel(1, { deltaMode: 2 }));
    expect(strip.scrollLeft).toBe(800);

    hook.unmount();
    strip.remove();
  });
});
