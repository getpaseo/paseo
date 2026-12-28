import { act, createRef, useCallback, useMemo, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

let root: Root;
let container: HTMLDivElement;

const scrollerStyle = { height: 160, overflowY: "auto" } as const;
const spacerStyle = { height: 300 };
const shortSpacerStyle = { height: 50 };
const stageStyle = { height: 600, overflow: "hidden" } as const;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("keeps a focused tooltip anchored while its trigger is visible", async () => {
  const scrollerRef = createRef<HTMLDivElement>();
  const offset = 6;
  act(() => {
    root.render(
      <>
        <button type="button">Before trigger</button>
        <div ref={scrollerRef} style={scrollerStyle}>
          <div style={spacerStyle} />
          <Tooltip>
            <TooltipTrigger accessibilityRole="button">
              <Text>Send</Text>
            </TooltipTrigger>
            <TooltipContent offset={offset}>
              <Text>Send message</Text>
            </TooltipContent>
          </Tooltip>
          <div style={spacerStyle} />
        </div>
        <button type="button">After trigger</button>
      </>,
    );
  });

  const scroller = scrollerRef.current;
  if (!scroller) throw new Error("Expected a scroll container");
  const trigger = page.getByRole("button", { name: "Send" });
  const tooltip = page.getByRole("tooltip");
  const gap = () =>
    trigger.element().getBoundingClientRect().top -
    tooltip.element().getBoundingClientRect().bottom;

  await page.getByRole("button", { name: "Before trigger" }).click();
  expect(scroller.scrollTop).toBe(0);
  await userEvent.keyboard("{Tab}");

  await expect.element(trigger).toHaveFocus();
  await expect.poll(() => scroller.scrollTop).toBeGreaterThan(0);
  await expect.element(tooltip).toBeVisible();
  await expect.poll(gap).toBeCloseTo(offset, 0);

  const nextScrollTop = scroller.scrollTop + 20;
  scroller.scrollTop = nextScrollTop;
  expect(scroller.scrollTop).toBe(nextScrollTop);
  await expect.poll(gap).toBeCloseTo(offset, 0);

  await trigger.hover();
  const wheelDelta = 32;
  await trigger.wheel({ delta: { y: wheelDelta } });
  await expect.poll(() => scroller.scrollTop).toBe(nextScrollTop + wheelDelta);
  await expect.element(trigger).toHaveFocus();
  await expect.element(tooltip).toBeVisible();
  await expect.poll(gap).toBeCloseTo(offset, 0);

  const visibleScrollTop = scroller.scrollTop;
  await trigger.wheel({ delta: { y: 145 } });
  await expect.poll(() => scroller.scrollTop).toBe(visibleScrollTop + 145);
  expect(trigger.element().getBoundingClientRect().bottom).toBeLessThan(
    scroller.getBoundingClientRect().top,
  );
  await expect.element(trigger).toHaveFocus();
  await expect.element(tooltip).not.toBeInTheDocument();

  scroller.scrollTop = visibleScrollTop;
  await expect.element(trigger).toHaveFocus();
  await expect.element(tooltip).toBeVisible();
  await expect.poll(gap).toBeCloseTo(offset, 0);

  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByRole("button", { name: "After trigger" })).toHaveFocus();
  await expect.element(tooltip).not.toBeInTheDocument();
});

it("dismisses a hovered tooltip only when its own container scrolls", async () => {
  const unrelatedScrollerRef = createRef<HTMLDivElement>();
  act(() => {
    root.render(
      <>
        <div ref={unrelatedScrollerRef} style={scrollerStyle}>
          <div style={spacerStyle} />
        </div>
        <div style={scrollerStyle}>
          <div style={shortSpacerStyle} />
          <Tooltip delayDuration={0}>
            <TooltipTrigger accessibilityRole="button">
              <Text>Send</Text>
            </TooltipTrigger>
            <TooltipContent>
              <Text>Send message</Text>
            </TooltipContent>
          </Tooltip>
          <div style={spacerStyle} />
        </div>
      </>,
    );
  });

  const unrelatedScroller = unrelatedScrollerRef.current;
  if (!unrelatedScroller) throw new Error("Expected an unrelated scroll container");
  const trigger = page.getByRole("button", { name: "Send" });
  const tooltip = page.getByRole("tooltip");
  await trigger.hover();
  await expect.element(tooltip).toBeVisible();

  const unrelatedScroll = new Promise((resolve) => {
    unrelatedScroller.addEventListener("scroll", resolve, { once: true });
  });
  unrelatedScroller.scrollTop = 20;
  await unrelatedScroll;
  await expect.element(tooltip).toBeVisible();

  const top = trigger.element().getBoundingClientRect().top;
  await trigger.wheel({ delta: { y: 5 } });
  await expect.poll(() => trigger.element().getBoundingClientRect().top).toBe(top - 5);
  await expect.element(tooltip).not.toBeInTheDocument();
});

it("positions content that mounts after the tooltip opened against the trigger's current rect", async () => {
  const offset = 6;

  function Harness() {
    const [mounted, setMounted] = useState(false);
    const [topSpacer, setTopSpacer] = useState(200);
    const topSpacerStyle = useMemo(() => ({ height: topSpacer }), [topSpacer]);
    const shiftAndMount = useCallback(() => {
      setTopSpacer(240);
      setMounted(true);
    }, []);
    return (
      <div style={stageStyle}>
        <div style={topSpacerStyle} />
        <Tooltip open>
          <TooltipTrigger accessibilityRole="button">
            <Text>Send</Text>
          </TooltipTrigger>
          {mounted ? (
            <TooltipContent offset={offset}>
              <Text>Send message</Text>
            </TooltipContent>
          ) : null}
          <button type="button" onClick={shiftAndMount}>
            Resolve path
          </button>
        </Tooltip>
      </div>
    );
  }

  act(() => root.render(<Harness />));

  const trigger = page.getByRole("button", { name: "Send" });
  const tooltip = page.getByRole("tooltip");
  const gap = () =>
    trigger.element().getBoundingClientRect().top -
    tooltip.element().getBoundingClientRect().bottom;
  await expect.element(tooltip).not.toBeInTheDocument();

  // A non-scroll layout shift and the content arriving in the same commit.
  await page.getByRole("button", { name: "Resolve path" }).click();

  await expect.element(tooltip).toBeVisible();
  await expect.poll(gap).toBeCloseTo(offset, 0);
});

function renderTooltip(enabled: boolean, recordChange: (open: boolean) => void) {
  act(() => {
    root.render(
      <Tooltip enabledOnDesktop={enabled} onOpenChange={recordChange}>
        <TooltipTrigger accessibilityRole="button">
          <Text>Send</Text>
        </TooltipTrigger>
        <TooltipContent>
          <Text>Send message</Text>
        </TooltipContent>
      </Tooltip>,
    );
  });
}

it("keeps a tooltip closed after disabling and re-enabling it under the pointer", async () => {
  const changes: boolean[] = [];
  const recordChange = (open: boolean) => changes.push(open);
  renderTooltip(true, recordChange);
  await page.getByRole("button", { name: "Send" }).hover();
  const tooltip = page.getByRole("tooltip");
  await expect.element(tooltip).toBeVisible();
  renderTooltip(false, recordChange);
  expect(changes.at(-1)).toBe(false);
  await expect.element(tooltip).not.toBeInTheDocument();
  renderTooltip(true, recordChange);
  await expect.element(tooltip).not.toBeInTheDocument();
});

it("keeps keyboard focus on a disabled-on-mobile tooltip trigger across 600px resizes", async () => {
  await page.viewport(1000, 700);
  act(() => {
    root.render(
      <>
        <button type="button">Before link</button>
        <Tooltip enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>
            <a href="#details">Open details</a>
          </TooltipTrigger>
          <TooltipContent>
            <Text>Details tooltip</Text>
          </TooltipContent>
        </Tooltip>
      </>,
    );
  });

  const link = page.getByRole("link", { name: "Open details" });
  const initialElement = link.element();
  await page.getByRole("button", { name: "Before link" }).click();
  await userEvent.keyboard("{Tab}");
  await expect.element(link).toHaveFocus();

  await page.viewport(480, 700);
  await expect.poll(() => window.innerWidth).toBe(480);
  expect(link.element()).toBe(initialElement);
  await expect.element(link).toHaveFocus();

  await page.viewport(1000, 700);
  await expect.poll(() => window.innerWidth).toBe(1000);
  expect(link.element()).toBe(initialElement);
  await expect.element(link).toHaveFocus();
});
