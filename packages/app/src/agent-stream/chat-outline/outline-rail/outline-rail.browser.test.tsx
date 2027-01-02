import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { createActivePromptPublisher, type ChatOutlinePrompt } from "../model";
import { ChatOutlineRail } from "./index";

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("React", React);
});

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function makePrompts(count: number): ChatOutlinePrompt[] {
  const baseTime = Date.parse("2026-12-07T09:00:00Z");
  return Array.from({ length: count }, (_, index) => ({
    seq: (index + 1) * 10,
    timestamp: new Date(baseTime + index * 60_000).toISOString(),
    preview: `Prompt ${index + 1}: investigate outline behavior on turn ${index + 1}`,
  }));
}

const OUTSIDE_TRANSCRIPT_STYLE = {
  position: "absolute" as const,
  left: 420,
  top: 200,
  width: 200,
  height: 200,
};

function paneStyle(paneHeight: number) {
  return {
    position: "relative" as const,
    width: 960,
    height: paneHeight,
  };
}

function mountRail(options: {
  count: number;
  activePromptIndex?: number;
  onJumpToPrompt?: (seq: number) => void;
  onPrefetchPrompt?: (seq: number) => void;
  paneHeight?: number;
}) {
  const prompts = makePrompts(options.count);
  const activePrompt = createActivePromptPublisher();
  if (options.activePromptIndex !== undefined) {
    const prompt = prompts[options.activePromptIndex];
    if (prompt) activePrompt.publish(prompt.seq);
  }
  const onJumpToPrompt = options.onJumpToPrompt ?? vi.fn();
  const onPrefetchPrompt = options.onPrefetchPrompt ?? vi.fn();
  const resolvedPaneStyle = paneStyle(options.paneHeight ?? 640);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <CoreRegistriesProvider>
        <View testID="chat-pane" style={resolvedPaneStyle}>
          <ChatOutlineRail
            prompts={prompts}
            activePrompt={activePrompt}
            onJumpToPrompt={onJumpToPrompt}
            onPrefetchPrompt={onPrefetchPrompt}
          />
          <View testID="outside-transcript" style={OUTSIDE_TRANSCRIPT_STYLE} />
        </View>
      </CoreRegistriesProvider>,
    );
  });
  mounted.push({ root, container });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  return { prompts, activePrompt, onJumpToPrompt, onPrefetchPrompt };
}

function mountRailInPanel(count: number) {
  const prompts = makePrompts(count);
  const activePrompt = createActivePromptPublisher();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const render = (active: boolean) => {
    act(() => {
      root.render(
        <CoreRegistriesProvider>
          <View testID="chat-pane" style={paneStyle(640)}>
            <RetainedPanelActivity active={active}>
              <ChatOutlineRail
                prompts={prompts}
                activePrompt={activePrompt}
                onJumpToPrompt={vi.fn()}
              />
            </RetainedPanelActivity>
            <View testID="outside-transcript" style={OUTSIDE_TRANSCRIPT_STYLE} />
          </View>
        </CoreRegistriesProvider>,
      );
    });
  };

  render(true);
  mounted.push({ root, container });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  return { prompts, setPanelActive: render };
}

async function emulateReducedMotion(value: "reduce" | "no-preference" | ""): Promise<void> {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value }],
  });
}

afterEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe("shared ChatOutlineRail", () => {
  beforeEach(async () => {
    await page.viewport(1280, 800);
  });

  it("preserves the 1:1 rail and single preview card at or below 24 prompts", async () => {
    const { prompts } = mountRail({ count: 24, activePromptIndex: 5 });

    const rail = page.getByTestId("chat-outline-rail");
    await expect.element(rail).toBeVisible();
    expect(rail.element().querySelectorAll('[role="tab"]')).toHaveLength(24);

    await page.getByTestId(`chat-outline-tick-${prompts[2]!.seq}`).hover();
    await expect.element(page.getByTestId("chat-outline-preview")).toBeVisible();
    await expect
      .element(page.getByTestId("chat-outline-preview"))
      .toHaveTextContent(prompts[2]!.preview);
    await expect.element(page.getByTestId("chat-outline-list")).not.toBeInTheDocument();
  });

  it("caps the rail at 24 ticks above 24 prompts and keeps active selection", async () => {
    mountRail({ count: 25, activePromptIndex: 24 });

    const rail = page.getByTestId("chat-outline-rail");
    await expect.element(rail).toBeVisible();
    const tabs = rail.element().querySelectorAll('[role="tab"]');
    expect(tabs).toHaveLength(24);
    expect(tabs[23]?.getAttribute("aria-selected")).toBe("true");
  });

  it("opens the scrubbing outline list beside the rail when hovering a tick and updates range on scrub", async () => {
    const { prompts } = mountRail({ count: 150, activePromptIndex: 122 });

    await page.getByTestId("chat-outline-range-tick-5").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();
    await expect.element(page.getByTestId("chat-outline-preview")).not.toBeInTheDocument();

    const railBox = page.getByTestId("chat-outline-rail").element().getBoundingClientRect();
    const listBox = list.element().getBoundingClientRect();
    expect(listBox.left).toBeGreaterThanOrEqual(railBox.right);

    // Tick 5 (6th of 24) covers 0-based 31..36 (1-based 32..37) centered in the 11-row window.
    await expect
      .element(page.getByTestId(`chat-outline-list-row-${prompts[33]!.seq}`))
      .toBeVisible();

    // Scrub down to tick 18 (prompts 112..118)
    await page.getByTestId("chat-outline-range-tick-18").hover();
    await expect
      .element(page.getByTestId(`chat-outline-list-row-${prompts[115]!.seq}`))
      .toBeVisible();
  });

  it("freezes scrubbing on pointer entry into the list, supports wheel scroll and click-to-jump", async () => {
    const onJumpToPrompt = vi.fn();
    const { prompts } = mountRail({ count: 150, activePromptIndex: 122, onJumpToPrompt });

    await page.getByTestId("chat-outline-range-tick-5").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();

    // Cross into the list; it must stay open and allow scrolling and row click.
    await list.hover();
    await expect.element(list).toBeVisible();

    const scroller = page.getByTestId("chat-outline-list-scroll").element() as HTMLElement;
    const beforeScrollTop = scroller.scrollTop;
    await list.wheel({ delta: { y: 140 } });
    await expect.poll(() => scroller.scrollTop).toBeGreaterThan(beforeScrollTop);

    const targetPrompt = prompts[35]!;
    await page.getByTestId(`chat-outline-list-row-${targetPrompt.seq}`).click();
    expect(onJumpToPrompt).toHaveBeenCalledWith(targetPrompt.seq);
    await expect.element(list).not.toBeInTheDocument();
  });

  it("jumps cleanly when clicking a tick directly on the rail", async () => {
    const onJumpToPrompt = vi.fn();
    const { prompts } = mountRail({ count: 150, activePromptIndex: 122, onJumpToPrompt });

    await page.getByTestId("chat-outline-range-tick-0").click();
    expect(onJumpToPrompt).toHaveBeenCalledWith(prompts[0]!.seq);
    await expect.element(page.getByTestId("chat-outline-list")).not.toBeInTheDocument();
  });

  it("dismisses on Escape and when moving away from both rail and list", async () => {
    mountRail({ count: 150, activePromptIndex: 122 });

    await page.getByTestId("chat-outline-range-tick-5").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();

    await userEvent.keyboard("{Escape}");
    await expect.element(list).not.toBeInTheDocument();

    await page.getByTestId("chat-outline-range-tick-6").hover();
    await expect.element(list).toBeVisible();

    await page.getByTestId("outside-transcript").hover();
    await expect.element(list).not.toBeInTheDocument();
  });

  it("virtualizes 500-prompt lists so only a small window of rows is mounted", async () => {
    mountRail({ count: 500, activePromptIndex: 410 });

    await page.getByTestId("chat-outline-range-tick-12").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();

    const renderedRows = list.element().querySelectorAll('[role="option"]');
    expect(renderedRows.length).toBeGreaterThanOrEqual(11);
    expect(renderedRows.length).toBeLessThan(40);
  });

  it("scrolls the open list when wheeling over the rail and clamps inside short viewports", async () => {
    mountRail({ count: 150, activePromptIndex: 122, paneHeight: 332 });

    const tick5 = page.getByTestId("chat-outline-range-tick-5");
    await tick5.hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();

    const paneBox = page.getByTestId("chat-pane").element().getBoundingClientRect();
    const listBox = list.element().getBoundingClientRect();
    expect(listBox.top).toBeGreaterThanOrEqual(paneBox.top);
    expect(listBox.bottom).toBeLessThanOrEqual(paneBox.bottom);

    const scroller = page.getByTestId("chat-outline-list-scroll").element() as HTMLElement;
    const beforeScrollTop = scroller.scrollTop;
    await tick5.wheel({ delta: { y: 112 } });
    await expect.poll(() => scroller.scrollTop).toBeGreaterThan(beforeScrollTop);
  });

  it("resumes scrubbing when moving back from the list onto the rail", async () => {
    const { prompts } = mountRail({ count: 150, activePromptIndex: 122 });

    await page.getByTestId("chat-outline-range-tick-5").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();

    await list.hover();
    await page.getByTestId("chat-outline-range-tick-20").hover();
    await expect
      .element(page.getByTestId(`chat-outline-list-row-${prompts[128]!.seq}`))
      .toBeVisible();
  });

  it("does not open the outline list during a crossing slower than the hover delay", async () => {
    mountRail({ count: 150, activePromptIndex: 122 });
    await page.getByTestId("outside-transcript").hover();

    const railEl = page.getByTestId("chat-outline-rail").element();
    const railBox = railEl.getBoundingClientRect();
    const tickEl = page.getByTestId("chat-outline-range-tick-10").element().parentElement!;
    const outsideEl = page.getByTestId("outside-transcript").element();
    const clientY = railBox.top + railBox.height / 2;
    const dispatch = (target: Element, type: string, init: PointerEventInit) =>
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, ...init }));
    const isListOpen = () => page.getByTestId("chat-outline-list").query() !== null;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const enteredAt = railBox.right - 1;
      // React works out who was entered from the element the pointer left.
      const enterRail = () =>
        dispatch(outsideEl, "pointerout", { relatedTarget: tickEl, clientX: enteredAt, clientY });
      enterRail();
      // 240 ms on the rail, against a hover delay of 150. An open list would outlive the 60 ms
      // between two looks, because it stays for 160 after the pointer leaves.
      for (let step = 1; step <= 4; step += 1) {
        await vi.advanceTimersByTimeAsync(60);
        expect(isListOpen(), `${step * 60} ms into the crossing`).toBe(false);
        dispatch(railEl, "pointermove", { clientX: enteredAt - step * 8, clientY });
      }
      dispatch(tickEl, "pointerout", { relatedTarget: outsideEl });
      for (let elapsed = 60; elapsed <= 240; elapsed += 60) {
        await vi.advanceTimersByTimeAsync(60);
        expect(isListOpen(), `${elapsed} ms after the crossing`).toBe(false);
      }

      enterRail();
      await vi.advanceTimersByTimeAsync(150);
      expect(isListOpen(), "resting where the crossing began").toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the outline list when tapped with touch and dismisses on outside tap", async () => {
    const onJumpToPrompt = vi.fn();
    const { prompts } = mountRail({ count: 150, activePromptIndex: 122, onJumpToPrompt });
    await page.getByTestId("outside-transcript").hover();

    const tick5Button = page.getByTestId("chat-outline-range-tick-5").element();
    const railEl = page.getByTestId("chat-outline-rail").element();
    railEl.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", isPrimary: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    railEl.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", isPrimary: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    tick5Button.dispatchEvent(
      new PointerEvent("click", { bubbles: true, pointerType: "touch", detail: 1 }),
    );

    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();
    expect(onJumpToPrompt).not.toHaveBeenCalled();
    await expect
      .element(page.getByTestId(`chat-outline-list-row-${prompts[33]!.seq}`))
      .toBeVisible();

    page
      .getByTestId("outside-transcript")
      .element()
      .dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", isPrimary: true }),
      );
    await expect.element(list).not.toBeInTheDocument();

    // Subsequent keyboard activation still jumps directly instead of staying in touch mode.
    (tick5Button as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(onJumpToPrompt).toHaveBeenCalledWith(prompts[33]!.seq);

    tick5Button.dispatchEvent(
      new PointerEvent("click", { bubbles: true, pointerType: "mouse", detail: 1 }),
    );
    expect(onJumpToPrompt).toHaveBeenCalledTimes(2);
    await expect.element(list).not.toBeInTheDocument();
  });

  it("normalizes line-mode and page-mode wheel events over the rail", async () => {
    mountRail({ count: 150, activePromptIndex: 122 });

    await page.getByTestId("chat-outline-range-tick-5").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();

    const railEl = page.getByTestId("chat-outline-rail").element();
    const scroller = page.getByTestId("chat-outline-list-scroll").element() as HTMLElement;
    const initialScrollTop = scroller.scrollTop;

    railEl.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 3, deltaMode: 1 }),
    );
    await expect.poll(() => scroller.scrollTop).toBe(initialScrollTop + 3 * 28);

    railEl.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 1, deltaMode: 2 }),
    );
    // A page is the list's own height, border included.
    await expect.poll(() => scroller.scrollTop).toBe(initialScrollTop + 3 * 28 + 316);
  });

  it("keeps the last prompt visible when hovering the final tick in a short pane", async () => {
    const { prompts } = mountRail({ count: 150, activePromptIndex: 10, paneHeight: 240 });

    await page.getByTestId("chat-outline-range-tick-23").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();

    const lastRow = page.getByTestId(`chat-outline-list-row-${prompts[149]!.seq}`);
    await expect.element(lastRow).toBeVisible();
    await expect
      .poll(() => {
        const listRect = list.element().getBoundingClientRect();
        const rowRect = lastRow.element().getBoundingClientRect();
        return rowRect.bottom <= listRect.bottom;
      })
      .toBe(true);
  });

  it("moves keyboard focus between prompt option rows on Tab", async () => {
    const { prompts } = mountRail({ count: 150, activePromptIndex: 122 });

    await page.getByTestId("chat-outline-range-tick-5").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();
    await list.hover();

    const row = page.getByTestId(`chat-outline-list-row-${prompts[33]!.seq}`);
    const rowEl = row.element() as HTMLElement;
    rowEl.focus();
    await userEvent.keyboard("{Tab}");
    const focused = document.activeElement as HTMLElement | null;
    expect(focused).not.toBe(rowEl);
    expect(focused?.getAttribute("role")).toBe("option");
  });

  it("jumps to the prompt of the focused row on Enter", async () => {
    const onJumpToPrompt = vi.fn();
    const { prompts } = mountRail({ count: 150, onJumpToPrompt });

    await page.getByTestId("chat-outline-range-tick-5").hover();
    await expect.element(page.getByTestId("chat-outline-list")).toBeVisible();
    await page.getByTestId("chat-outline-list").hover();
    (
      page.getByTestId(`chat-outline-list-row-${prompts[33]!.seq}`).element() as HTMLElement
    ).focus();
    await userEvent.keyboard("{Tab}{Enter}");

    await expect.poll(() => onJumpToPrompt.mock.calls).toEqual([[prompts[34]!.seq]]);
    await expect.element(page.getByTestId("chat-outline-list")).not.toBeInTheDocument();
  });

  it("keeps focus on a row while the rail scrubs the list elsewhere", async () => {
    const { prompts } = mountRail({ count: 500 });

    await page.getByTestId("chat-outline-range-tick-0").hover();
    await expect.element(page.getByTestId("chat-outline-list")).toBeVisible();
    const testId = `chat-outline-list-row-${prompts[2]!.seq}`;
    await userEvent.keyboard("{Tab}");
    (page.getByTestId(testId).element() as HTMLElement).focus();

    await page.getByTestId("chat-outline-range-tick-20").hover();
    await expect
      .element(page.getByTestId(`chat-outline-list-row-${prompts[420]!.seq}`))
      .toBeVisible();
    expect(document.activeElement?.getAttribute("data-testid")).toBe(testId);
  });

  it("drops the preview card when the pane becomes inactive", async () => {
    const { prompts, setPanelActive } = mountRailInPanel(8);

    await page.getByTestId(`chat-outline-tick-${prompts[2]!.seq}`).hover();
    await expect.element(page.getByTestId("chat-outline-preview")).toBeVisible();

    setPanelActive(false);
    await expect.element(page.getByTestId("chat-outline-preview")).not.toBeInTheDocument();
  });

  it("drops the preview card when the window loses focus", async () => {
    const { prompts } = mountRail({ count: 8 });

    await page.getByTestId(`chat-outline-tick-${prompts[2]!.seq}`).hover();
    await expect.element(page.getByTestId("chat-outline-preview")).toBeVisible();

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await expect.element(page.getByTestId("chat-outline-preview")).not.toBeInTheDocument();
  });

  it("drops the preview card when the pointer leaves the window", async () => {
    const { prompts } = mountRail({ count: 8 });

    await page.getByTestId(`chat-outline-tick-${prompts[2]!.seq}`).hover();
    await expect.element(page.getByTestId("chat-outline-preview")).toBeVisible();

    act(() => {
      window.dispatchEvent(new PointerEvent("pointerout", { relatedTarget: null }));
    });
    await expect.element(page.getByTestId("chat-outline-preview")).not.toBeInTheDocument();
  });

  it("fits the rail to its ticks, 8 px apart and centred in the pane", async () => {
    mountRail({ count: 24 });
    const pane = page.getByTestId("chat-pane").element().getBoundingClientRect();
    const rail = page.getByTestId("chat-outline-rail").element().getBoundingClientRect();
    expect(rail.height).toBe(192);
    expect(rail.width).toBe(36);
    expect(rail.top - pane.top).toBe((pane.height - 192) / 2);
    const tops = [
      ...page.getByTestId("chat-outline-rail").element().querySelectorAll('[role="tab"]'),
    ].map((tab) => tab.getBoundingClientRect().top - rail.top);
    expect(tops).toEqual(Array.from({ length: 24 }, (_, index) => index * 8));
  });

  it("jumps from the preview card's tick and keeps the pointer's place", async () => {
    const onJumpToPrompt = vi.fn();
    const { prompts } = mountRail({ count: 8, onJumpToPrompt });
    await page.getByTestId(`chat-outline-tick-${prompts[3]!.seq}`).click();
    expect(onJumpToPrompt).toHaveBeenCalledExactlyOnceWith(prompts[3]!.seq);
  });

  it("previews the prompt with keyboard focus and jumps to it on Enter", async () => {
    const onJumpToPrompt = vi.fn();
    const { prompts } = mountRail({ count: 8, onJumpToPrompt });
    await userEvent.keyboard("{Tab}{Tab}");
    await expect
      .element(page.getByTestId("chat-outline-preview"))
      .toHaveTextContent(prompts[1]!.preview);

    await userEvent.keyboard("{Enter}");
    expect(onJumpToPrompt).toHaveBeenCalledExactlyOnceWith(prompts[1]!.seq);
    await expect.element(page.getByTestId("chat-outline-preview")).not.toBeInTheDocument();
  });

  it("puts the preview card away on Escape, for the keyboard and for the pointer", async () => {
    const { prompts } = mountRail({ count: 8 });
    await page.getByTestId("outside-transcript").hover();
    const preview = page.getByTestId("chat-outline-preview");
    await userEvent.keyboard("{Tab}");
    await expect.element(preview).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(preview).not.toBeInTheDocument();

    await page.getByTestId(`chat-outline-tick-${prompts[3]!.seq}`).hover();
    await expect.element(preview).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(preview).not.toBeInTheDocument();
  });

  it("opens the list from keyboard focus and closes it when focus leaves", async () => {
    mountRail({ count: 150, activePromptIndex: 122 });
    await page.getByTestId("outside-transcript").hover();
    await userEvent.keyboard("{Tab}");
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();

    act(() => (document.activeElement as HTMLElement).blur());
    await expect.element(list).not.toBeInTheDocument();
  });

  it("keeps the list open while the pointer rests between the rail and the list", async () => {
    mountRail({ count: 150, activePromptIndex: 122 });
    await page.getByTestId("chat-outline-range-tick-12").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();

    const railBox = page.getByTestId("chat-outline-rail").element().getBoundingClientRect();
    await page.elementLocator(document.body).hover({
      position: { x: railBox.right + 2, y: railBox.top + railBox.height / 2 },
      force: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    await expect.element(list).toBeVisible();
  });

  it("prevents the wheel's default action over the rail only while the list is open", async () => {
    mountRail({ count: 150, activePromptIndex: 122 });
    const rail = page.getByTestId("chat-outline-rail").element();
    const wheel = () =>
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 28, deltaMode: 0 });
    expect(rail.dispatchEvent(wheel())).toBe(true);

    await page.getByTestId("chat-outline-range-tick-5").hover();
    await expect.element(page.getByTestId("chat-outline-list")).toBeVisible();
    expect(rail.dispatchEvent(wheel())).toBe(false);
  });

  it("paints no frame with a gap in the list or the old tick's tint while scrubbing", async () => {
    const { prompts } = mountRail({ count: 500, activePromptIndex: 410 });
    const indexBySeq = new Map(prompts.map((prompt, index) => [String(prompt.seq), index]));
    await page.getByTestId("chat-outline-range-tick-1").hover();
    await expect.element(page.getByTestId("chat-outline-list")).toBeVisible();

    const scroller = page.getByTestId("chat-outline-list-scroll").element() as HTMLElement;
    const foreground = "rgb(17, 17, 17)";
    // What the reader sees: the rows inside the viewport, and which of them stand out.
    const readFrame = () => {
      const viewport = scroller.getBoundingClientRect();
      const visible = [...scroller.querySelectorAll<HTMLElement>('[role="option"]')].filter(
        (row) => {
          const box = row.getBoundingClientRect();
          return box.bottom > viewport.top && box.top < viewport.bottom;
        },
      );
      const position = (row: HTMLElement) =>
        indexBySeq.get(row.dataset.testid!.replace("chat-outline-list-row-", ""))!;
      return {
        rows: visible.map(position),
        pointed: visible
          .filter((row) => getComputedStyle(row.children[1]!).color === foreground)
          .map(position),
      };
    };

    const frames: Array<{ tick: number; rows: number[]; pointed: number[] }> = [];
    const slotOf = (tick: number) =>
      page.getByTestId(`chat-outline-range-tick-${tick}`).element().parentElement!;
    let from = slotOf(1);
    for (const tick of [20, 3, 22, 9, 8, 7, 15, 2]) {
      // React turns the pointer leaving one slot for another into `onPointerEnter`.
      const to = slotOf(tick);
      from.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: to }));
      from = to;
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          frames.push({ tick, ...readFrame() });
          resolve();
        });
      });
    }

    for (const frame of frames) {
      const start = Math.floor((frame.tick * 500) / 24);
      const end = Math.floor(((frame.tick + 1) * 500) / 24);
      expect(frame.rows.length).toBeGreaterThanOrEqual(11);
      expect(frame.rows).toEqual(frame.rows.map((_, offset) => frame.rows[0]! + offset));
      expect(frame.pointed).toEqual(frame.rows.filter((row) => row >= start && row < end));
      expect(frame.pointed.length).toBeGreaterThanOrEqual(11);
    }
  });

  it("magnifies the ticks around the pointer over time, falling off at three ticks", async () => {
    const { prompts } = mountRail({ count: 12 });
    const pillWidth = (index: number) =>
      page
        .getByTestId(`chat-outline-tick-${prompts[index]!.seq}`)
        .element()
        .firstElementChild!.getBoundingClientRect().width;
    expect(pillWidth(5)).toBe(10);

    await page.getByTestId(`chat-outline-tick-${prompts[5]!.seq}`).hover();
    await expect.poll(() => pillWidth(5)).toBe(26);
    expect(pillWidth(4)).toBeCloseTo(22, 0);
    expect(pillWidth(6)).toBeCloseTo(22, 0);
    expect(pillWidth(7)).toBeCloseTo(14, 0);
    expect(pillWidth(8)).toBe(10);
  });

  it("marks the pointed tick without growing it when the system asks for reduced motion", async () => {
    await emulateReducedMotion("reduce");
    try {
      const { prompts } = mountRail({ count: 12 });
      const tick = page.getByTestId(`chat-outline-tick-${prompts[5]!.seq}`);
      const pill = tick.element().firstElementChild!;
      const restingColor = getComputedStyle(pill.firstElementChild!).backgroundColor;

      await tick.hover();
      await expect.element(page.getByTestId("chat-outline-preview")).toBeVisible();
      expect(getComputedStyle(pill.firstElementChild!).backgroundColor).not.toBe(restingColor);
      expect(pill.getBoundingClientRect().width).toBe(10);

      // The setting can change while the app runs.
      await emulateReducedMotion("no-preference");
      await expect.poll(() => pill.getBoundingClientRect().width).toBe(26);
    } finally {
      await emulateReducedMotion("");
    }
  });

  it("fires prefetch only after a 65 ms dwell and cancels on fast sweeps and rail leave", async () => {
    const onPrefetchPrompt = vi.fn();
    const { prompts } = mountRail({ count: 12, onPrefetchPrompt });
    await page.getByTestId("outside-transcript").hover();

    const outsideEl = page.getByTestId("outside-transcript").element();
    const slotOf = (index: number) =>
      page.getByTestId(`chat-outline-tick-${prompts[index]!.seq}`).element().parentElement!;
    const movePointer = (from: Element, to: Element) =>
      from.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: to }));

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Fast sweep across 6 ticks at 20 ms each: 0 prefetch callbacks.
      let prev: Element = outsideEl;
      for (let index = 0; index < 6; index += 1) {
        const next = slotOf(index);
        movePointer(prev, next);
        prev = next;
        await vi.advanceTimersByTimeAsync(20);
      }
      expect(onPrefetchPrompt).not.toHaveBeenCalled();

      // Leaving the rail before 65 ms cancels the last pending dwell timer.
      movePointer(prev, outsideEl);
      await vi.advanceTimersByTimeAsync(100);
      expect(onPrefetchPrompt).not.toHaveBeenCalled();

      // Resting on a tick for 65 ms triggers exactly one prefetch for that prompt.
      movePointer(outsideEl, slotOf(4));
      await vi.advanceTimersByTimeAsync(64);
      expect(onPrefetchPrompt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onPrefetchPrompt).toHaveBeenCalledExactlyOnceWith(prompts[4]!.seq);
    } finally {
      vi.useRealTimers();
    }
  });

  it("triggers immediate prefetch on press-in for both ticks and popover list rows", async () => {
    const onPrefetchPrompt = vi.fn();
    const { prompts } = mountRail({ count: 12, onPrefetchPrompt });
    await page.getByTestId("outside-transcript").hover();

    const outsideEl = page.getByTestId("outside-transcript").element();
    const tickEl = page.getByTestId(`chat-outline-tick-${prompts[3]!.seq}`).element();
    const slotEl = tickEl.parentElement!;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Dwell starts on enter, press-in cancels dwell and fires immediately once.
      outsideEl.dispatchEvent(
        new PointerEvent("pointerout", { bubbles: true, relatedTarget: slotEl }),
      );
      tickEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1 }));
      expect(onPrefetchPrompt).toHaveBeenCalledExactlyOnceWith(prompts[3]!.seq);
      await vi.advanceTimersByTimeAsync(100);
      expect(onPrefetchPrompt).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    // Also verify popover list rows dwell-prefetch and press-in prefetch.
    const listPrefetch = vi.fn();
    const longChat = mountRail({ count: 80, onPrefetchPrompt: listPrefetch });
    await page.getByTestId("chat-outline-range-tick-5").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();
    listPrefetch.mockClear();

    const targetPrompt = longChat.prompts[17]!;
    const rowEl = page.getByTestId(`chat-outline-list-row-${targetPrompt.seq}`).element();
    const rowOuter = rowEl.parentElement!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Hovering a row for 65 ms without pressing fires prefetch once for that row.
      list
        .element()
        .dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: rowOuter }));
      await vi.advanceTimersByTimeAsync(64);
      expect(listPrefetch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(listPrefetch).toHaveBeenCalledExactlyOnceWith(targetPrompt.seq);
      listPrefetch.mockClear();

      // Leaving the row onto the list surface itself cancels the pending dwell timer.
      list
        .element()
        .dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: rowOuter }));
      await vi.advanceTimersByTimeAsync(20);
      rowOuter.dispatchEvent(
        new PointerEvent("pointerout", { bubbles: true, relatedTarget: list.element() }),
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(listPrefetch).not.toHaveBeenCalled();

      // Leaving the list before 65 ms cancels a pending dwell timer.
      list
        .element()
        .dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: rowOuter }));
      await vi.advanceTimersByTimeAsync(20);
      rowOuter.dispatchEvent(
        new PointerEvent("pointerout", {
          bubbles: true,
          relatedTarget: list.element().parentElement!,
        }),
      );
      list
        .element()
        .parentElement!.dispatchEvent(
          new PointerEvent("pointerout", { bubbles: true, relatedTarget: outsideEl }),
        );
      await vi.advanceTimersByTimeAsync(100);
      expect(listPrefetch).not.toHaveBeenCalled();

      // Re-entering and pressing down fires immediately and cancels dwell.
      outsideEl.dispatchEvent(
        new PointerEvent("pointerout", { bubbles: true, relatedTarget: rowOuter }),
      );
      rowEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, buttons: 1 }));
      expect(listPrefetch).toHaveBeenCalledExactlyOnceWith(targetPrompt.seq);
      await vi.advanceTimersByTimeAsync(100);
      expect(listPrefetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    // Escape within 65 ms dismisses the list and cancels the pending row dwell timer.
    listPrefetch.mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      list
        .element()
        .dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: rowOuter }));
      await vi.advanceTimersByTimeAsync(20);
      await userEvent.keyboard("{Escape}");
      await vi.advanceTimersByTimeAsync(100);
      expect(listPrefetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
