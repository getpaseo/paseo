import React, { act, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, ScrollView, Text, View, type ViewStyle } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";

const overlayProbe = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));

vi.mock("./menu-overlay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./menu-overlay")>();
  const ReactModule = await import("react");
  return {
    ...actual,
    MenuOverlay: function ProbedMenuOverlay(
      props: React.ComponentProps<typeof actual.MenuOverlay>,
    ) {
      ReactModule.useEffect(() => {
        overlayProbe.mounts += 1;
        return () => {
          overlayProbe.unmounts += 1;
        };
      }, []);
      return ReactModule.createElement(actual.MenuOverlay, props);
    },
  };
});

import {
  MenuCheckboxItem,
  MenuHint,
  MenuItem,
  MenuRoot,
  MenuSubTrigger,
  MenuSurface,
  MenuTextField,
  MenuTrigger,
  useMenuSubTrigger,
  type MenuPageDefinition,
  type Size,
} from "./index";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../context-menu";
import { AnchoredSurface, MenuOverlay } from "./menu-overlay";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

/**
 * A real browser, because the regression lives in Reanimated's web entering path: it snapshots
 * the surface's rect when a custom keyframe ends and writes that rect back as inline
 * top/left/width/height when it cleans the keyframe up, 750ms after the animation starts.
 * Anything that moved or resized the surface in between is undone by that write.
 */

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function mount(node: ReactNode): void {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<CoreRegistriesProvider>{node}</CoreRegistriesProvider>));
  mounted.push({ root, container });
}

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  if (window.innerWidth !== 1280 || window.innerHeight !== 800) {
    await page.viewport(1280, 800);
  }
});

const OFFSET = 12;
const PILL_POSITION = { position: "absolute", top: 700, left: 40 } as const;
const SHORT: Size = { width: 200, height: 40 };
const TALL: Size = { width: 200, height: 240 };
const WIDE: Size = { width: 480, height: 40 };
/** Inside the window between the entering animation ending and Reanimated's cleanup. */
const GROWS_BEFORE_CLEANUP_MS = 400;
/** Past Reanimated's cleanup, where the surface used to keep a fixed height. */
const GROWS_AFTER_CLEANUP_MS = 1_000;
/** Long enough after the content grew for anything that would write to the surface to land. */
const SETTLE_MS = 1_200;

/** Plain timers, not `act`: an async `act` holds every update until it resolves. */
function wait(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function element(testID: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`${testID} did not render`);
  return found;
}

/** Stands in for a popover whose data lands after it opened, like a plugin's first RPC. */
function GrowsAfterOpen({ afterMs, from, to }: { afterMs: number; from: Size; to: Size }) {
  const [grown, setGrown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setGrown(true), afterMs);
    return () => clearTimeout(timer);
  }, [afterMs]);
  return <View testID="body" style={grown ? to : from} />;
}

function mountMenuAbovePill(body: ReactNode): void {
  mount(
    <View style={PILL_POSITION}>
      <MenuRoot>
        <MenuTrigger testID="pill" accessibilityLabel="Open panel">
          <Text>Open panel</Text>
        </MenuTrigger>
        <MenuSurface
          side="top"
          align="start"
          offset={OFFSET}
          minWidth={280}
          maxWidth={620}
          testID="panel"
        >
          {body}
        </MenuSurface>
      </MenuRoot>
    </View>,
  );
  act(() => element("pill").click());
}

function mountMenuWithPressHandler(onPress: () => void, onOpenChange: (open: boolean) => void) {
  mount(
    <MenuRoot onOpenChange={onOpenChange}>
      <MenuTrigger accessibilityRole="button" accessibilityLabel="Open menu" onPress={onPress}>
        <Text>Open menu</Text>
      </MenuTrigger>
    </MenuRoot>,
  );
}

describe("anchored menu surface on web", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("calls the trigger's press handler before opening the menu", async () => {
    const events: string[] = [];
    mountMenuWithPressHandler(
      () => events.push("press"),
      (open) => events.push(open ? "open" : "close"),
    );

    await page.getByRole("button", { name: "Open menu" }).click();

    expect(events).toEqual(["press", "open"]);
  });

  it.each([GROWS_BEFORE_CLEANUP_MS, GROWS_AFTER_CLEANUP_MS])(
    "stays on its anchor when its content grows %ims after opening",
    async (afterMs) => {
      mountMenuAbovePill(<GrowsAfterOpen afterMs={afterMs} from={SHORT} to={TALL} />);

      await wait(afterMs + SETTLE_MS);

      const pill = element("pill").getBoundingClientRect();
      const panel = element("panel").getBoundingClientRect();
      expect(panel.height).toBeGreaterThan(240);
      expect(panel.bottom).toBeLessThanOrEqual(pill.top);
    },
  );

  it("mounts its content once per open", async () => {
    const lifecycle: string[] = [];
    function RecordsMounts() {
      useEffect(() => {
        lifecycle.push("mount");
        return () => {
          lifecycle.push("unmount");
        };
      }, []);
      return <View testID="body" style={SHORT} />;
    }
    mountMenuAbovePill(<RecordsMounts />);

    await wait(SETTLE_MS);

    expect(element("panel").getBoundingClientRect().bottom).toBeLessThanOrEqual(
      element("pill").getBoundingClientRect().top,
    );
    expect(lifecycle).toEqual(["mount"]);
  });

  it("widens when its content widens after the entering animation", async () => {
    mountMenuAbovePill(<GrowsAfterOpen afterMs={GROWS_BEFORE_CLEANUP_MS} from={SHORT} to={WIDE} />);

    await wait(GROWS_BEFORE_CLEANUP_MS + SETTLE_MS);

    const body = element("body").getBoundingClientRect();
    const panel = element("panel").getBoundingClientRect();
    expect(panel.width).toBeGreaterThanOrEqual(body.width);
  });
});

const SUB_PAGES: MenuPageDefinition[] = [
  {
    id: "show",
    title: "Show",
    content: (
      <MenuItem testID="show-option" closeOnSelect={false}>
        Archived
      </MenuItem>
    ),
  },
];

/** Past the grace a flyout is given after the pointer leaves, so a queued close has landed. */
const HOVER_CLOSE_SETTLED_MS = 600;

/**
 * A tap as the browser reports it: the finger enters the row as it lands and leaves it as it
 * lifts, and only then does the click arrive.
 */
function tap(target: HTMLElement): void {
  const pointer = (type: string) =>
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, pointerType: "touch", isPrimary: true }),
    );
  act(() => {
    pointer("pointerover");
    pointer("pointerdown");
    pointer("pointerup");
    pointer("pointerout");
    target.click();
  });
}

describe("submenu flyout on a touch screen", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("stays open after a tap on its row, and after a tap inside it", async () => {
    mount(
      <MenuRoot>
        <MenuTrigger testID="pill" accessibilityLabel="Open menu">
          <Text>Open menu</Text>
        </MenuTrigger>
        <MenuSurface pages={SUB_PAGES} testID="panel">
          <MenuSubTrigger id="show" testID="show-row">
            Show
          </MenuSubTrigger>
        </MenuSurface>
      </MenuRoot>,
    );
    act(() => element("pill").click());

    tap(element("show-row"));
    await wait(HOVER_CLOSE_SETTLED_MS);
    tap(element("show-option"));
    await wait(HOVER_CLOSE_SETTLED_MS);

    expect(document.querySelector('[data-testid="show-option"]')).not.toBeNull();
  });
});

/** A mouse resting on a row: the browser reports it entering, with no click. */
function hover(target: HTMLElement): void {
  act(() => {
    target.dispatchEvent(
      new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse", isPrimary: true }),
    );
  });
}

/** Past the hover-open delay, so a timer the close left behind has fired. */
const HOVER_OPEN_SETTLED_MS = 300;

describe("submenu hover cut short by closing the menu", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("reopens on its root page", async () => {
    mount(
      <MenuRoot>
        <MenuTrigger testID="pill" accessibilityLabel="Open menu">
          <Text>Open menu</Text>
        </MenuTrigger>
        <MenuSurface pages={SUB_PAGES} testID="panel">
          <MenuSubTrigger id="show" testID="show-row">
            Show
          </MenuSubTrigger>
        </MenuSurface>
      </MenuRoot>,
    );
    act(() => element("pill").click());
    await wait(FLYOUT_PLACED_MS);

    hover(element("show-row"));
    act(() => element("panel-backdrop").click());
    await wait(HOVER_OPEN_SETTLED_MS);
    act(() => element("pill").click());
    await wait(FLYOUT_PLACED_MS);

    expect(document.querySelector('[data-testid="show-row"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="panel-show"]')).toBeNull();
  });
});

/**
 * A flyout overlaps its parent by a few points (`SUBMENU_OVERLAP`, plus the surface border on the
 * left side). It must stop short of the 13pt inset where the parent's labels start.
 */
const MAX_OVERLAP = 12;
/** Past the hover-open delay and the surface's first placement. */
const FLYOUT_PLACED_MS = 400;

const AT_RIGHT_EDGE = { position: "absolute", top: 40, right: 8 } as const;
const AWAY_FROM_EDGE = { position: "absolute", top: 40, left: 40 } as const;

function mountSubmenuAt(position: typeof AT_RIGHT_EDGE | typeof AWAY_FROM_EDGE): void {
  mount(
    <View style={position}>
      <MenuRoot>
        <MenuTrigger testID="pill" accessibilityLabel="Open menu">
          <Text>Open menu</Text>
        </MenuTrigger>
        <MenuSurface pages={SUB_PAGES} align="end" minWidth={220} testID="panel">
          <MenuSubTrigger id="show" testID="show-row">
            Show
          </MenuSubTrigger>
        </MenuSurface>
      </MenuRoot>
    </View>,
  );
  act(() => element("pill").click());
}

describe("submenu flyout side", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("opens to the left of a menu at the right edge instead of covering it", async () => {
    mountSubmenuAt(AT_RIGHT_EDGE);
    await wait(FLYOUT_PLACED_MS);
    act(() => element("show-row").click());
    await wait(FLYOUT_PLACED_MS);

    const panel = element("panel").getBoundingClientRect();
    const flyout = element("panel-show").getBoundingClientRect();
    expect(flyout.right).toBeLessThanOrEqual(panel.left + MAX_OVERLAP);
    expect(flyout.left).toBeGreaterThanOrEqual(0);
  });

  it("opens to the right when there is room", async () => {
    mountSubmenuAt(AWAY_FROM_EDGE);
    await wait(FLYOUT_PLACED_MS);
    act(() => element("show-row").click());
    await wait(FLYOUT_PLACED_MS);

    const panel = element("panel").getBoundingClientRect();
    const flyout = element("panel-show").getBoundingClientRect();
    expect(flyout.left).toBeGreaterThanOrEqual(panel.right - MAX_OVERLAP);
  });
});

function scrollerInside(root: HTMLElement): HTMLElement {
  const candidates = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
  const scroller = candidates.find((candidate) => {
    const overflowY = getComputedStyle(candidate).overflowY;
    return (
      (overflowY === "auto" || overflowY === "scroll") &&
      candidate.scrollHeight > candidate.clientHeight + 1
    );
  });
  if (!scroller) throw new Error("The scrollable menu surface has no scroll viewport");
  return scroller;
}

describe("scrollable menu surface on window resize", () => {
  const ITEM_COUNT = 40;

  beforeEach(async () => {
    await page.viewport(1280, 720);
  });

  it("stays inside the window when shrunk and scrolls to the last item", async () => {
    mount(
      <View style={AWAY_FROM_EDGE}>
        <MenuRoot>
          <MenuTrigger testID="pill" accessibilityLabel="Open menu">
            <Text>Open menu</Text>
          </MenuTrigger>
          <MenuSurface scrollable width={232} testID="panel">
            {Array.from({ length: ITEM_COUNT }, (_, index) => (
              <MenuItem key={index} testID={`scroll-item-${index}`} closeOnSelect={false}>
                {`Item ${index}`}
              </MenuItem>
            ))}
          </MenuSurface>
        </MenuRoot>
      </View>,
    );
    act(() => element("pill").click());

    await expect
      .poll(() => {
        const found = document.querySelector('[data-testid="panel"]');
        return found instanceof HTMLElement ? found.getBoundingClientRect().top : -9999;
      })
      .toBeGreaterThan(0);

    const panel = element("panel");
    const initialRect = panel.getBoundingClientRect();
    expect(initialRect.top).toBeGreaterThanOrEqual(0);
    expect(initialRect.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(initialRect.height).toBeLessThan(window.innerHeight);

    // Wait for initial item focus so it does not reset scroll position right after scrolling.
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("scroll-item-0");

    const lastItem = element(`scroll-item-${ITEM_COUNT - 1}`);
    expect(lastItem.getBoundingClientRect().bottom).toBeGreaterThan(window.innerHeight);

    await page.viewport(1280, 540);
    await expect.poll(() => panel.getBoundingClientRect().bottom).toBeLessThanOrEqual(540);

    const scroller = scrollerInside(panel);
    act(() => {
      scroller.scrollTop = scroller.scrollHeight;
    });
    await expect
      .poll(() => {
        const row = lastItem.getBoundingClientRect();
        const surface = panel.getBoundingClientRect();
        return row.top >= surface.top && row.bottom <= surface.bottom + 1;
      })
      .toBe(true);
  });
});

const BOUNDED_MAX_HEIGHT = 440;
const RAW_ROOT_STYLE: ViewStyle = { flex: 1, minHeight: 0 };
const RAW_SCROLL_STYLE: ViewStyle = { flex: 1 };
const RAW_HEADER_STYLE: ViewStyle = { height: 48, justifyContent: "center" };
const RAW_FOOTER_STYLE: ViewStyle = { height: 48, justifyContent: "center" };
const RAW_ROW_STYLE: ViewStyle = { height: 40, justifyContent: "center" };
const RAW_SHORT_STYLE: ViewStyle = { height: 96, justifyContent: "center" };
const RAW_OVERFLOW_STYLE: ViewStyle = { height: 900 };

function mountBoundedRawCanvas(body: ReactNode): void {
  mount(
    <View style={AWAY_FROM_EDGE}>
      <MenuRoot>
        <MenuTrigger testID="pill" accessibilityLabel="Open panel">
          <Text>Open panel</Text>
        </MenuTrigger>
        <MenuSurface
          scrollable={false}
          minWidth={280}
          maxWidth={420}
          maxHeight={BOUNDED_MAX_HEIGHT}
          testID="panel"
        >
          {body}
        </MenuSurface>
      </MenuRoot>
    </View>,
  );
  act(() => element("pill").click());
}

describe("bounded non-scrollable menu surface (raw canvas)", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("hugs short content with 0px outer padding", async () => {
    mountBoundedRawCanvas(
      <View testID="raw-short" style={RAW_SHORT_STYLE}>
        <Text>Short</Text>
      </View>,
    );

    await expect
      .poll(() => {
        const found = document.querySelector('[data-testid="panel"]');
        return found instanceof HTMLElement ? found.getBoundingClientRect().top : -9999;
      })
      .toBeGreaterThan(0);

    const panel = element("panel").getBoundingClientRect();
    const shortBox = element("raw-short").getBoundingClientRect();
    // 1px border on each side, 0px outer padding.
    expect(panel.height).toBeLessThan(150);
    expect(Math.abs(shortBox.top - panel.top - 1)).toBeLessThanOrEqual(1);
    expect(Math.abs(panel.bottom - shortBox.bottom - 1)).toBeLessThanOrEqual(1);
    expect(Math.abs(shortBox.left - panel.left - 1)).toBeLessThanOrEqual(1);
    expect(Math.abs(panel.right - shortBox.right - 1)).toBeLessThanOrEqual(1);
  });

  it("caps tall header + ScrollView + footer at maxHeight, pins header/footer, and scrolls body", async () => {
    mountBoundedRawCanvas(
      <View style={RAW_ROOT_STYLE}>
        <View testID="raw-header" style={RAW_HEADER_STYLE}>
          <Text>Fixed Header</Text>
        </View>
        <ScrollView testID="raw-scroll" style={RAW_SCROLL_STYLE}>
          {Array.from({ length: 30 }, (_, index) => (
            <View key={index} testID={`raw-row-${index}`} style={RAW_ROW_STYLE}>
              <Text>{`Row ${index}`}</Text>
            </View>
          ))}
        </ScrollView>
        <View testID="raw-footer" style={RAW_FOOTER_STYLE}>
          <Text>Fixed Footer</Text>
        </View>
      </View>,
    );

    await expect
      .poll(() => {
        const found = document.querySelector('[data-testid="panel"]');
        return found instanceof HTMLElement ? found.getBoundingClientRect().top : -9999;
      })
      .toBeGreaterThan(0);

    const panel = element("panel");
    const panelRect = panel.getBoundingClientRect();
    const headerBefore = element("raw-header").getBoundingClientRect();
    const footerBefore = element("raw-footer").getBoundingClientRect();
    expect(panelRect.height).toBeLessThanOrEqual(BOUNDED_MAX_HEIGHT + 1);
    expect(panelRect.height).toBeGreaterThan(400);
    expect(Math.abs(headerBefore.top - panelRect.top - 1)).toBeLessThanOrEqual(1);
    expect(Math.abs(panelRect.bottom - footerBefore.bottom - 1)).toBeLessThanOrEqual(1);

    const scroller = scrollerInside(panel);
    const lastRow = element("raw-row-29");
    expect(lastRow.getBoundingClientRect().bottom).toBeGreaterThan(footerBefore.top);

    act(() => {
      scroller.scrollTop = scroller.scrollHeight;
    });

    await expect
      .poll(() => {
        const row = lastRow.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        return row.top >= scrollerRect.top - 1 && row.bottom <= scrollerRect.bottom + 1;
      })
      .toBe(true);

    // Header and footer remain pinned in place after scrolling.
    expect(element("raw-header").getBoundingClientRect().top).toBe(headerBefore.top);
    expect(element("raw-footer").getBoundingClientRect().bottom).toBe(footerBefore.bottom);
  });

  it("clips tall non-scrolling content at maxHeight and respects shorter viewports", async () => {
    mountBoundedRawCanvas(
      <View testID="raw-overflow" style={RAW_OVERFLOW_STYLE}>
        <Text>Tall static</Text>
      </View>,
    );

    await expect
      .poll(() => {
        const found = document.querySelector('[data-testid="panel"]');
        return found instanceof HTMLElement ? found.getBoundingClientRect().top : -9999;
      })
      .toBeGreaterThan(0);

    const panel = element("panel");
    expect(panel.getBoundingClientRect().height).toBeLessThanOrEqual(BOUNDED_MAX_HEIGHT + 1);
    expect(getComputedStyle(panel).overflowY).toBe("hidden");

    await page.viewport(1280, 360);
    await expect.poll(() => panel.getBoundingClientRect().height).toBeLessThanOrEqual(360 - 16 + 1);
  });
});

/** A menu whose "Rename" item swaps in a focused field, the way an inline rename does. */
function RenamingMenu() {
  const [renaming, setRenaming] = useState(false);
  const startRenaming = useCallback(() => setRenaming(true), []);
  return (
    <View style={AWAY_FROM_EDGE}>
      <MenuRoot>
        <MenuTrigger testID="pill" accessibilityRole="button" accessibilityLabel="Open menu">
          <Text>Open menu</Text>
        </MenuTrigger>
        <MenuSurface testID="panel">
          <MenuItem testID="copy">Copy</MenuItem>
          <MenuItem testID="rename" onSelect={startRenaming}>
            Rename
          </MenuItem>
        </MenuSurface>
      </MenuRoot>
      {renaming ? <input data-testid="name-field" autoFocus /> : null}
    </View>
  );
}

const ROW_POSITION = { position: "absolute", top: 100, left: 40, width: 200, height: 32 } as const;

async function nextAnimationFrame(): Promise<void> {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function flushMicrotaskAndFrames(): Promise<void> {
  await Promise.resolve();
  await nextAnimationFrame();
  await nextAnimationFrame();
}

/**
 * Waits for the surface to leave its off-screen measuring position (-9999) and for the animation
 * frame that `useFocusFirstMenuItemOnPlace` schedules after placement to run. Waiting on
 * `activeElement` alone is not enough because the overlay's own focus trap focuses the first item
 * before placement finishes, letting the later placement frame reset ArrowDown navigation.
 */
async function waitForMenuPlacedAndFocused(
  panelTestID: string,
  firstItemTestID: string,
): Promise<void> {
  await expect
    .poll(
      () =>
        document.querySelector(`[data-testid="${panelTestID}"]`)?.getBoundingClientRect().left ??
        -9999,
    )
    .toBeGreaterThanOrEqual(0);
  await nextAnimationFrame();
  await nextAnimationFrame();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-testid"))
    .toBe(firstItemTestID);
}

describe("closed menu popover", () => {
  beforeEach(async () => {
    overlayProbe.mounts = 0;
    overlayProbe.unmounts = 0;
    await page.viewport(1280, 900);
  });

  it("keeps no popover in the tree until it opens, and none after it closes", async () => {
    mount(<RenamingMenu />);
    expect(overlayProbe).toEqual({ mounts: 0, unmounts: 0 });

    for (let opening = 0; opening < 2; opening += 1) {
      act(() => element("pill").click());
      await expect.poll(() => document.querySelector('[data-testid="copy"]')).not.toBeNull();
      expect(overlayProbe).toEqual({ mounts: opening + 1, unmounts: opening });

      act(() => element("panel-backdrop").click());
      expect(document.querySelector('[data-testid="copy"]')).toBeNull();
      expect(overlayProbe).toEqual({ mounts: opening + 1, unmounts: opening + 1 });
    }
  });

  it("moves between items with the arrow keys and returns focus to the trigger", async () => {
    mount(<RenamingMenu />);
    element("pill").focus();

    for (const close of ["{Escape}", "{Enter}"]) {
      await userEvent.keyboard("{Enter}");
      await waitForMenuPlacedAndFocused("panel", "copy");
      await userEvent.keyboard("{ArrowDown}");
      expect(document.activeElement?.getAttribute("data-testid")).toBe("rename");
      await userEvent.keyboard("{ArrowUp}");
      expect(document.activeElement?.getAttribute("data-testid")).toBe("copy");

      await userEvent.keyboard(close);
      await expect.poll(() => document.activeElement).toBe(element("pill"));
      expect(document.querySelector('[data-testid="copy"]')).toBeNull();
    }
  });

  it("leaves focus in a field that a picked item opened", async () => {
    mount(<RenamingMenu />);
    element("pill").focus();
    await userEvent.keyboard("{Enter}");
    await waitForMenuPlacedAndFocused("panel", "copy");
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("rename");

    await userEvent.keyboard("{Enter}");

    await expect.poll(() => document.activeElement?.getAttribute("data-testid")).toBe("name-field");
    expect(document.querySelector('[data-testid="copy"]')).toBeNull();
    // Unmount cleanup defers focus restoration to a microtask; flush it and confirm the field
    // keeps focus.
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(document.activeElement).toBe(element("name-field"));
  });

  it("does not reopen a row hover card when closing its context menu from the backdrop", async () => {
    function RowWithHoverAndMenu() {
      const [open, setOpen] = useState(false);
      return (
        <View style={ROW_POSITION}>
          <HoverCard disabled={open}>
            <HoverCardTrigger>
              <ContextMenu open={open} onOpenChange={setOpen}>
                <ContextMenuTrigger
                  testID="row"
                  accessibilityRole="button"
                  accessibilityLabel="Row"
                >
                  <Text>Row</Text>
                </ContextMenuTrigger>
                <ContextMenuContent testID="ctx">
                  <ContextMenuItem testID="copy-path">Copy path</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            </HoverCardTrigger>
            <HoverCardContent placement="right" testID="hover-card">
              <Text>Details</Text>
            </HoverCardContent>
          </HoverCard>
        </View>
      );
    }

    mount(<RowWithHoverAndMenu />);
    const row = element("row");
    // Focus the row before right-clicking so the closing context menu has an opener to restore to.
    row.focus();
    await page.getByTestId("row").hover();
    await expect.poll(() => document.querySelector('[data-testid="hover-card"]')).not.toBeNull();

    await page.getByTestId("row").click({ button: "right" });
    await expect.poll(() => document.querySelector('[data-testid="ctx"]')).not.toBeNull();
    await expect.poll(() => document.querySelector('[data-testid="hover-card"]')).toBeNull();
    await waitForMenuPlacedAndFocused("ctx", "copy-path");

    let rowFocusCount = 0;
    const onRowFocusIn = () => {
      rowFocusCount += 1;
    };
    row.addEventListener("focusin", onRowFocusIn);
    try {
      await page.getByTestId("ctx-backdrop").click();
      await expect.poll(() => document.querySelector('[data-testid="ctx"]')).toBeNull();
      await expect.poll(() => rowFocusCount).toBeGreaterThan(0);
      expect(document.activeElement).toBe(row);
      // Let any React update triggered by focusin commit before asserting the card stayed closed.
      await flushMicrotaskAndFrames();
      expect(document.querySelector('[data-testid="hover-card"]')).toBeNull();
    } finally {
      row.removeEventListener("focusin", onRowFocusIn);
    }
  });
});

const DUO_MENU_CASES = [
  {
    name: "folded portrait (466x678, right inset 84)",
    width: 466,
    height: 678,
    insets: { top: 26, right: 84, bottom: 26, left: 0 },
    contentArea: { x: 0, width: 382 },
    triggerRect: { x: 396, y: 580, width: 44, height: 48 },
  },
  {
    name: "folded landscape (678x466, left inset 84)",
    width: 678,
    height: 466,
    insets: { top: 26, right: 0, bottom: 26, left: 84 },
    contentArea: { x: 84, width: 594 },
    triggerRect: { x: 26, y: 340, width: 44, height: 48 },
  },
  {
    name: "unfolded landscape (951x669, right inset 84)",
    width: 951,
    height: 669,
    insets: { top: 26, right: 84, bottom: 26, left: 0 },
    contentArea: { x: 0, width: 867 },
    triggerRect: { x: 881, y: 540, width: 44, height: 48 },
  },
] as const;

const MENU_NOOP = () => {};
const FULL_WIDTH_MENU_BODY_STYLE: ViewStyle = { padding: 12 };
const FIXED_MENU_BODY_STYLE: ViewStyle = { width: 220, padding: 12 };
const getMenuWindowWidth = () => window.innerWidth;

function BarMenuHarness({
  triggerRect,
  fullWidth = false,
}: {
  triggerRect: { x: number; y: number; width: number; height: number };
  fullWidth?: boolean;
}) {
  const anchorRef = useRef<View | null>(null);
  return (
    <MenuOverlay visible onClose={MENU_NOOP}>
      <AnchoredSurface
        open
        onClose={MENU_NOOP}
        anchorRect={triggerRect}
        anchorRef={anchorRef}
        side="bottom"
        align="end"
        minWidth={220}
        fullWidth={fullWidth}
        horizontalPadding={16}
        testID="bar-anchored-menu"
      >
        <View style={fullWidth ? FULL_WIDTH_MENU_BODY_STYLE : FIXED_MENU_BODY_STYLE}>
          <Text>Workspace actions</Text>
        </View>
      </AnchoredSurface>
    </MenuOverlay>
  );
}

describe("MenuOverlay contentArea clamping", () => {
  for (const pose of DUO_MENU_CASES) {
    it(`clamps bar-anchored popover inside contentArea on ${pose.name}`, async () => {
      await page.viewport(pose.width, pose.height);
      mount(
        <SafeAreaInsetsContext.Provider value={pose.insets}>
          <ViewportProvider>
            <BarMenuHarness triggerRect={pose.triggerRect} />
          </ViewportProvider>
        </SafeAreaInsetsContext.Provider>,
      );

      await expect
        .poll(() => {
          const found = document.querySelector('[data-testid="bar-anchored-menu"]');
          return found instanceof HTMLElement && found.getBoundingClientRect().left >= -1000;
        })
        .toBe(true);

      const rect = element("bar-anchored-menu").getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(pose.contentArea.x);
      expect(rect.right).toBeLessThanOrEqual(pose.contentArea.x + pose.contentArea.width);
    });
  }

  it("fits a fullWidth menu inside contentArea on folded landscape", async () => {
    const pose = DUO_MENU_CASES[1];
    await page.viewport(pose.width, pose.height);
    await expect.poll(getMenuWindowWidth).toBe(pose.width);
    mount(
      <SafeAreaInsetsContext.Provider value={pose.insets}>
        <ViewportProvider>
          <BarMenuHarness triggerRect={pose.triggerRect} fullWidth />
        </ViewportProvider>
      </SafeAreaInsetsContext.Provider>,
    );

    await expect
      .poll(() => {
        const found = document.querySelector('[data-testid="bar-anchored-menu"]');
        return (
          found instanceof HTMLElement &&
          Math.round(found.getBoundingClientRect().width) === pose.contentArea.width - 32
        );
      })
      .toBe(true);

    const rect = element("bar-anchored-menu").getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(pose.contentArea.x);
    expect(rect.right).toBeLessThanOrEqual(pose.contentArea.x + pose.contentArea.width);
    expect(Math.round(rect.width)).toBe(pose.contentArea.width - 32);
  });
});

function DisabledAndCheckboxMenuHarness({
  onSelect,
  onToggle,
}: {
  onSelect: (id: string) => void;
  onToggle: (next: boolean) => void;
}) {
  const [checked, setChecked] = useState(false);
  const selectDisabledFirst = useCallback(() => onSelect("disabled-first"), [onSelect]);
  const selectFirstEnabled = useCallback(() => onSelect("first-enabled"), [onSelect]);
  const selectDisabledMiddle = useCallback(() => onSelect("disabled-middle"), [onSelect]);
  const selectLastEnabled = useCallback(() => onSelect("last-enabled"), [onSelect]);
  const handleToggle = useCallback(() => {
    const next = !checked;
    setChecked(next);
    onToggle(next);
  }, [checked, onToggle]);

  return (
    <View style={AWAY_FROM_EDGE}>
      <MenuRoot>
        <MenuTrigger testID="trigger" accessibilityRole="button" accessibilityLabel="Open menu">
          <Text>Open</Text>
        </MenuTrigger>
        <MenuSurface testID="menu">
          <MenuItem disabled testID="disabled-first" onSelect={selectDisabledFirst}>
            Disabled first
          </MenuItem>
          <MenuItem testID="first-enabled" onSelect={selectFirstEnabled}>
            First enabled
          </MenuItem>
          <MenuItem disabled testID="disabled-middle" onSelect={selectDisabledMiddle}>
            Disabled middle
          </MenuItem>
          <MenuCheckboxItem checked={checked} onToggle={handleToggle} testID="checkbox-item">
            Toggle me
          </MenuCheckboxItem>
          <MenuItem testID="last-enabled" onSelect={selectLastEnabled}>
            Last enabled
          </MenuItem>
        </MenuSurface>
      </MenuRoot>
    </View>
  );
}

function NestedSubmenuHarness({ onSelect }: { onSelect: (id: string) => void }) {
  const selectL1First = useCallback(() => onSelect("l1-first"), [onSelect]);
  const selectL2First = useCallback(() => onSelect("l2-first"), [onSelect]);
  const selectL2Second = useCallback(() => onSelect("l2-second"), [onSelect]);
  const selectRootFirst = useCallback(() => onSelect("root-first"), [onSelect]);
  const selectRootLast = useCallback(() => onSelect("root-last"), [onSelect]);
  const pages = React.useMemo<MenuPageDefinition[]>(
    () => [
      {
        id: "level1",
        title: "Level 1",
        content: (
          <>
            <MenuItem disabled testID="l1-disabled">
              L1 Disabled
            </MenuItem>
            <MenuItem testID="l1-first" onSelect={selectL1First}>
              L1 First
            </MenuItem>
            <MenuSubTrigger id="level2" testID="l1-sub-trigger">
              Level 2
            </MenuSubTrigger>
          </>
        ),
      },
      {
        id: "level2",
        title: "Level 2",
        content: (
          <>
            <MenuItem testID="l2-first" onSelect={selectL2First}>
              L2 First
            </MenuItem>
            <MenuItem testID="l2-second" onSelect={selectL2Second}>
              L2 Second
            </MenuItem>
          </>
        ),
      },
    ],
    [selectL1First, selectL2First, selectL2Second],
  );

  return (
    <View style={AWAY_FROM_EDGE}>
      <MenuRoot>
        <MenuTrigger testID="trigger" accessibilityRole="button" accessibilityLabel="Open menu">
          <Text>Open</Text>
        </MenuTrigger>
        <MenuSurface pages={pages} testID="menu">
          <MenuItem testID="root-first" onSelect={selectRootFirst}>
            Root First
          </MenuItem>
          <MenuSubTrigger id="level1" testID="root-sub-trigger">
            Level 1
          </MenuSubTrigger>
          <MenuItem testID="root-last" onSelect={selectRootLast}>
            Root Last
          </MenuItem>
        </MenuSurface>
      </MenuRoot>
    </View>
  );
}

function CustomSubTriggerRow({ id, label }: { id: string; label: string }) {
  const { anchorRef, anchorProps, subMenu } = useMenuSubTrigger({ id });
  return (
    <View ref={anchorRef} collapsable={false} {...anchorProps}>
      <MenuItem subMenu={subMenu} testID={`custom-sub-${id}`}>
        {label}
      </MenuItem>
    </View>
  );
}

function EmbeddedControlMenuHarness({ onSegmentPress }: { onSegmentPress: () => void }) {
  const pages = React.useMemo<MenuPageDefinition[]>(
    () => [
      {
        id: "sources",
        title: "Sources",
        content: <MenuItem testID="sources-item">Claude</MenuItem>,
      },
    ],
    [],
  );

  return (
    <View style={AWAY_FROM_EDGE}>
      <MenuRoot>
        <MenuTrigger testID="trigger" accessibilityRole="button" accessibilityLabel="Open menu">
          <Text>Open</Text>
        </MenuTrigger>
        <MenuSurface pages={pages} testID="menu">
          <MenuSubTrigger id="sources" testID="sources-trigger">
            Sources
          </MenuSubTrigger>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Display percentage"
            onPress={onSegmentPress}
            testID="embedded-segment"
          >
            <Text>Percentage</Text>
          </Pressable>
        </MenuSurface>
      </MenuRoot>
    </View>
  );
}

function CustomSubTriggerAndSiblingMenuHarness({ onSelect }: { onSelect: (id: string) => void }) {
  const selectHostAction = useCallback(() => onSelect("host-action"), [onSelect]);
  const selectSourceAction = useCallback(() => onSelect("source-action"), [onSelect]);
  const pages = React.useMemo<MenuPageDefinition[]>(
    () => [
      {
        id: "host-a",
        title: "Host A",
        content: (
          <MenuItem testID="host-a-action" onSelect={selectHostAction}>
            Install
          </MenuItem>
        ),
      },
      {
        id: "sources",
        title: "Sources",
        content: (
          <MenuItem testID="sources-action" onSelect={selectSourceAction}>
            All sources
          </MenuItem>
        ),
      },
    ],
    [selectHostAction, selectSourceAction],
  );

  return (
    <View style={AWAY_FROM_EDGE}>
      <MenuRoot>
        <MenuTrigger testID="trigger" accessibilityRole="button" accessibilityLabel="Open menu">
          <Text>Open</Text>
        </MenuTrigger>
        <MenuSurface pages={pages} testID="menu">
          <CustomSubTriggerRow id="host-a" label="Host A" />
          <MenuSubTrigger id="sources" testID="sources-row">
            Sources
          </MenuSubTrigger>
        </MenuSurface>
      </MenuRoot>
    </View>
  );
}

function TextFieldMenuHarness({ onSubmit }: { onSubmit: (value: string) => void }) {
  const [value, setValue] = useState("");
  const handleSubmit = useCallback(() => onSubmit(value), [onSubmit, value]);
  const handleSelectItem = useCallback(() => onSubmit("item"), [onSubmit]);
  return (
    <View style={AWAY_FROM_EDGE}>
      <MenuRoot>
        <MenuTrigger testID="trigger" accessibilityRole="button" accessibilityLabel="Open menu">
          <Text>Open</Text>
        </MenuTrigger>
        <MenuSurface testID="menu">
          <MenuTextField
            onChangeText={setValue}
            placeholder="Label name"
            autoFocus
            onSubmitEditing={handleSubmit}
            testID="menu-field"
          />
          <MenuItem testID="create-btn" onSelect={handleSelectItem}>
            Create
          </MenuItem>
        </MenuSurface>
      </MenuRoot>
    </View>
  );
}

describe("menu keyboard navigation across items, disabled rows, submenus, hover, and text fields", () => {
  beforeEach(async () => {
    await page.viewport(1280, 900);
  });

  it("auto-selects first enabled item, skips disabled rows, wraps, supports Home/End, and activates once on Enter and Space", async () => {
    const onSelect = vi.fn();
    const onToggle = vi.fn();

    mount(<DisabledAndCheckboxMenuHarness onSelect={onSelect} onToggle={onToggle} />);
    act(() => element("trigger").click());
    await waitForMenuPlacedAndFocused("menu", "first-enabled");

    // ArrowDown skips disabled-middle and lands on checkbox-item.
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("checkbox-item");

    // Space toggles checkbox once without closing the menu.
    await userEvent.keyboard(" ");
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith(true);
    expect(document.querySelector('[data-testid="menu"]')).not.toBeNull();

    // End jumps to last-enabled; ArrowDown wraps to first-enabled.
    await userEvent.keyboard("{End}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("last-enabled");
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("first-enabled");

    // ArrowUp wraps to last-enabled; Home jumps back to first-enabled.
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("last-enabled");
    await userEvent.keyboard("{Home}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("first-enabled");

    // Enter activates first-enabled exactly once and closes the menu.
    await userEvent.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("first-enabled");
    expect(document.querySelector('[data-testid="menu"]')).toBeNull();
  });

  it("opens nested submenus with ArrowRight/Enter, focuses their first enabled item, closes with ArrowLeft restoring parent trigger focus, and Escape closes all restoring trigger focus", async () => {
    const onSelect = vi.fn();

    mount(<NestedSubmenuHarness onSelect={onSelect} />);

    element("trigger").focus();
    act(() => element("trigger").click());
    await waitForMenuPlacedAndFocused("menu", "root-first");

    // Move to root submenu trigger and open with ArrowRight.
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("root-sub-trigger");
    await userEvent.keyboard("{ArrowRight}");
    await waitForMenuPlacedAndFocused("menu-level1", "l1-first");

    // Navigate to nested submenu trigger and open with Enter.
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("l1-sub-trigger");
    await userEvent.keyboard("{Enter}");
    await waitForMenuPlacedAndFocused("menu-level2", "l2-first");

    // ArrowDown inside level 2.
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("l2-second");

    // ArrowLeft closes level 2 and restores focus to l1-sub-trigger.
    await userEvent.keyboard("{ArrowLeft}");
    await expect.poll(() => document.querySelector('[data-testid="menu-level2"]')).toBeNull();
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("l1-sub-trigger");

    // ArrowLeft again closes level 1 and restores focus to root-sub-trigger.
    await userEvent.keyboard("{ArrowLeft}");
    await expect.poll(() => document.querySelector('[data-testid="menu-level1"]')).toBeNull();
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("root-sub-trigger");

    // Reopen level 1, then Escape closes the entire menu and restores focus to trigger.
    await userEvent.keyboard("{ArrowRight}");
    await waitForMenuPlacedAndFocused("menu-level1", "l1-first");
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[data-testid="menu"]')).toBeNull();
    await expect.poll(() => document.activeElement).toBe(element("trigger"));
  });

  it("coordinates pointer hover with keyboard navigation without fighting", async () => {
    mount(
      <View style={AWAY_FROM_EDGE}>
        <MenuRoot>
          <MenuTrigger testID="trigger" accessibilityRole="button" accessibilityLabel="Open menu">
            <Text>Open</Text>
          </MenuTrigger>
          <MenuSurface testID="menu">
            <MenuItem testID="item-a">Item A</MenuItem>
            <MenuItem testID="item-b">Item B</MenuItem>
            <MenuItem testID="item-c">Item C</MenuItem>
          </MenuSurface>
        </MenuRoot>
      </View>,
    );

    act(() => element("trigger").click());
    await waitForMenuPlacedAndFocused("menu", "item-a");

    // Hovering item-b moves active selection to item-b.
    const itemB = element("item-b");
    const rectB = itemB.getBoundingClientRect();
    act(() => {
      itemB.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: rectB.left + 12,
          clientY: rectB.top + 8,
        }),
      );
    });
    await expect.poll(() => document.activeElement?.getAttribute("data-testid")).toBe("item-b");

    // ArrowDown continues from item-b to item-c.
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("item-c");
  });

  it("ArrowRight enters an already hover-opened submenu and ArrowDown closes it while advancing", async () => {
    mount(
      <View style={AWAY_FROM_EDGE}>
        <MenuRoot>
          <MenuTrigger testID="trigger" accessibilityRole="button" accessibilityLabel="Open menu">
            <Text>Open</Text>
          </MenuTrigger>
          <MenuSurface pages={SUB_PAGES} testID="menu">
            <MenuSubTrigger id="show" testID="show-row">
              Show
            </MenuSubTrigger>
            <MenuItem testID="after-show">After Show</MenuItem>
          </MenuSurface>
        </MenuRoot>
      </View>,
    );

    act(() => element("trigger").click());
    await waitForMenuPlacedAndFocused("menu", "show-row");

    // Hover opens the flyout while focus remains on show-row.
    hover(element("show-row"));
    await expect.poll(() => document.querySelector('[data-testid="menu-show"]')).not.toBeNull();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("show-row");

    // ArrowRight immediately enters the already-open flyout and focuses its first item.
    await userEvent.keyboard("{ArrowRight}");
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("show-option");

    // ArrowLeft closes the flyout and returns focus to show-row.
    await userEvent.keyboard("{ArrowLeft}");
    await expect.poll(() => document.querySelector('[data-testid="menu-show"]')).toBeNull();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("show-row");

    // Reopen via hover, then ArrowDown closes the hovered flyout and advances to after-show.
    hover(element("show-row"));
    await expect.poll(() => document.querySelector('[data-testid="menu-show"]')).not.toBeNull();
    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.querySelector('[data-testid="menu-show"]')).toBeNull();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("after-show");
  });

  it("does not steal Space, Arrow, or Enter from an auto-focused MenuTextField, while Escape still closes", async () => {
    const onSubmit = vi.fn();

    mount(<TextFieldMenuHarness onSubmit={onSubmit} />);
    act(() => element("trigger").click());
    await expect.poll(() => document.querySelector('[data-testid="menu-field"]')).not.toBeNull();
    await nextAnimationFrame();
    await nextAnimationFrame();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("menu-field");

    await userEvent.keyboard("hi there");
    expect((element("menu-field") as HTMLInputElement).value).toBe("hi there");
    expect(onSubmit).not.toHaveBeenCalled();

    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("menu-field");

    await userEvent.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("hi there");

    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector('[data-testid="menu"]')).toBeNull();
  });

  it("lets Enter activate an embedded non-item control after Tab instead of opening the previous submenu", async () => {
    const onSegmentPress = vi.fn();

    mount(<EmbeddedControlMenuHarness onSegmentPress={onSegmentPress} />);
    act(() => element("trigger").click());
    await waitForMenuPlacedAndFocused("menu", "sources-trigger");

    // Tab moves focus off the MenuSubTrigger onto the embedded Pressable button.
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement?.getAttribute("data-testid")).toBe("embedded-segment");

    // Enter activates the embedded button and does not open the Sources submenu.
    await userEvent.keyboard("{Enter}");
    expect(onSegmentPress).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="menu-sources"]')).toBeNull();
  });

  it("supports custom useMenuSubTrigger rows with ArrowRight/Enter and restores ArrowLeft focus to hovered sibling", async () => {
    const onSelect = vi.fn();

    mount(<CustomSubTriggerAndSiblingMenuHarness onSelect={onSelect} />);
    act(() => element("trigger").click());
    await waitForMenuPlacedAndFocused("menu", "custom-sub-host-a");

    // ArrowRight on a custom useMenuSubTrigger row opens its submenu and focuses its first item.
    await userEvent.keyboard("{ArrowRight}");
    await waitForMenuPlacedAndFocused("menu-host-a", "host-a-action");

    // ArrowLeft closes host-a and returns focus to custom-sub-host-a.
    await userEvent.keyboard("{ArrowLeft}");
    await expect.poll(() => document.querySelector('[data-testid="menu-host-a"]')).toBeNull();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("custom-sub-host-a");

    // Hover sibling "sources", move pointer into its child item, then press ArrowLeft -> focuses sources-row.
    hover(element("sources-row"));
    await expect.poll(() => document.querySelector('[data-testid="menu-sources"]')).not.toBeNull();
    const sourcesAction = element("sources-action");
    const rect = sourcesAction.getBoundingClientRect();
    act(() => {
      sourcesAction.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: rect.left + 10,
          clientY: rect.top + 8,
        }),
      );
    });
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("sources-action");

    await userEvent.keyboard("{ArrowLeft}");
    await expect.poll(() => document.querySelector('[data-testid="menu-sources"]')).toBeNull();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("sources-row");

    // Hover host-a to open its flyout, move pointer directly to sibling sources-row, then press
    // ArrowRight before the old flyout closes: sources opens and receives keyboard focus.
    hover(element("custom-sub-host-a"));
    await expect.poll(() => document.querySelector('[data-testid="menu-host-a"]')).not.toBeNull();
    const sourcesRow = element("sources-row");
    const sourcesRect = sourcesRow.getBoundingClientRect();
    act(() => {
      sourcesRow.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: sourcesRect.left + 12,
          clientY: sourcesRect.top + 8,
        }),
      );
    });
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("sources-row");
    await userEvent.keyboard("{ArrowRight}");
    await waitForMenuPlacedAndFocused("menu-sources", "sources-action");
  });

  it("closes an empty submenu (no focusable items) on ArrowLeft while keeping parent trigger focus", async () => {
    const emptyPages: MenuPageDefinition[] = [
      {
        id: "archived",
        title: "Archived agents",
        content: <MenuHint testID="empty-hint">No archived agents</MenuHint>,
      },
    ];
    mount(
      <View style={AWAY_FROM_EDGE}>
        <MenuRoot>
          <MenuTrigger testID="trigger" accessibilityRole="button" accessibilityLabel="Open menu">
            <Text>Open</Text>
          </MenuTrigger>
          <MenuSurface pages={emptyPages} testID="menu">
            <MenuSubTrigger id="archived" testID="archived-row">
              Archived agents
            </MenuSubTrigger>
          </MenuSurface>
        </MenuRoot>
      </View>,
    );

    act(() => element("trigger").click());
    await waitForMenuPlacedAndFocused("menu", "archived-row");

    await userEvent.keyboard("{ArrowRight}");
    await expect.poll(() => document.querySelector('[data-testid="menu-archived"]')).not.toBeNull();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("archived-row");

    await userEvent.keyboard("{ArrowLeft}");
    await expect.poll(() => document.querySelector('[data-testid="menu-archived"]')).toBeNull();
    expect(document.activeElement?.getAttribute("data-testid")).toBe("archived-row");
  });
});
