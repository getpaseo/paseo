import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { createActivePromptPublisher, type ChatOutlinePrompt } from "./model";
import { ChatOutlineRail } from "./rail.web";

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
  paneHeight?: number;
}) {
  const prompts = makePrompts(options.count);
  const activePrompt = createActivePromptPublisher();
  if (options.activePromptIndex !== undefined) {
    const prompt = prompts[options.activePromptIndex];
    if (prompt) activePrompt.publish(prompt.seq);
  }
  const onJumpToPrompt = options.onJumpToPrompt ?? vi.fn();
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
          />
          <View testID="outside-transcript" style={OUTSIDE_TRANSCRIPT_STYLE} />
        </View>
      </CoreRegistriesProvider>,
    );
  });
  mounted.push({ root, container });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  return { prompts, activePrompt, onJumpToPrompt };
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

afterEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

function measureTabsSpan(railElement: Element): number {
  const tabs = railElement.querySelectorAll('[role="tab"]');
  const first = tabs[0]?.getBoundingClientRect();
  const last = tabs[tabs.length - 1]?.getBoundingClientRect();
  if (!first || !last) return 0;
  return last.bottom - first.top;
}

describe("ChatOutlineRail", () => {
  beforeEach(async () => {
    await page.viewport(1280, 800);
  });

  it("preserves the 1:1 rail and single preview card at or below 24 prompts", async () => {
    const { prompts } = mountRail({ count: 24, activePromptIndex: 5 });

    const rail = page.getByTestId("chat-outline-rail");
    await expect.element(rail).toBeVisible();
    expect(rail.element().querySelectorAll('[role="tab"]')).toHaveLength(24);
    expect(measureTabsSpan(rail.element())).toBeCloseTo(192, 0);

    await page.getByTestId(`chat-outline-tick-${prompts[2]!.seq}`).hover();
    await expect.element(page.getByTestId("chat-outline-preview")).toBeVisible();
    await expect
      .element(page.getByTestId("chat-outline-preview"))
      .toHaveTextContent(prompts[2]!.preview);
    await expect.element(page.getByTestId("chat-outline-list")).not.toBeInTheDocument();
  });

  it("caps the rail at 24 ticks (192px) above 24 prompts with zero height jump", async () => {
    mountRail({ count: 25, activePromptIndex: 24 });

    const rail = page.getByTestId("chat-outline-rail");
    await expect.element(rail).toBeVisible();
    const tabs = rail.element().querySelectorAll('[role="tab"]');
    expect(tabs).toHaveLength(24);
    expect(rail.element().getBoundingClientRect().height).toBeCloseTo(192, 0);
    expect(measureTabsSpan(rail.element())).toBeCloseTo(192, 0);
    expect(tabs[23]?.getAttribute("aria-selected")).toBe("true");
  });

  it("opens the 320x316 scrubbing outline list when hovering a tick and updates range on scrub", async () => {
    const { prompts } = mountRail({ count: 150, activePromptIndex: 122 });

    await page.getByTestId("chat-outline-range-tick-5").hover();
    const list = page.getByTestId("chat-outline-list");
    await expect.element(list).toBeVisible();
    await expect.element(page.getByTestId("chat-outline-preview")).not.toBeInTheDocument();

    const railBox = page.getByTestId("chat-outline-rail").element().getBoundingClientRect();
    const listBox = list.element().getBoundingClientRect();
    expect(listBox.width).toBeCloseTo(320, 0);
    expect(listBox.height).toBeCloseTo(316, 0);
    expect(listBox.left - railBox.right).toBeCloseTo(4, 0);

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
    expect(listBox.top).toBeGreaterThanOrEqual(paneBox.top + 8);
    expect(listBox.bottom).toBeLessThanOrEqual(paneBox.bottom - 8);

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

  it("does not open the outline list when crossing horizontally across the rail", async () => {
    mountRail({ count: 150, activePromptIndex: 122 });
    await page.getByTestId("outside-transcript").hover();

    const railBox = page.getByTestId("chat-outline-rail").element().getBoundingClientRect();
    const railEl = page.getByTestId("chat-outline-rail").element();
    const tickEl = page.getByTestId("chat-outline-range-tick-10").element().parentElement!;
    const outsideEl = page.getByTestId("outside-transcript").element();

    railEl.dispatchEvent(
      new PointerEvent("pointerover", {
        bubbles: true,
        relatedTarget: outsideEl,
        clientX: railBox.right - 1,
        clientY: railBox.top + railBox.height / 2,
      }),
    );
    tickEl.dispatchEvent(
      new PointerEvent("pointerover", {
        bubbles: true,
        relatedTarget: railEl,
      }),
    );
    for (let step = 1; step <= 4; step += 1) {
      railEl.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: railBox.right - 1 - step * 8,
          clientY: railBox.top + railBox.height / 2,
        }),
      );
    }
    tickEl.dispatchEvent(
      new PointerEvent("pointerout", {
        bubbles: true,
        relatedTarget: outsideEl,
      }),
    );
    railEl.dispatchEvent(
      new PointerEvent("pointerout", {
        bubbles: true,
        relatedTarget: outsideEl,
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 220));
    await expect.element(page.getByTestId("chat-outline-list")).not.toBeInTheDocument();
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
    expect(scroller.scrollTop).toBe(initialScrollTop + 3 * 28);

    railEl.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 1, deltaMode: 2 }),
    );
    expect(scroller.scrollTop).toBe(initialScrollTop + 3 * 28 + scroller.clientHeight);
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

  it("shows a visible focus marker when a prompt row receives keyboard focus", async () => {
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
    expect(focused?.getAttribute("role")).toBe("option");
    expect(getComputedStyle(focused!).borderTopColor).not.toBe("rgba(0, 0, 0, 0)");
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
});
