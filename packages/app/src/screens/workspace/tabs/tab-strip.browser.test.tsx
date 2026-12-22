import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  pointerWithin,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import { TabStrip, type TabStripProps } from "@/screens/workspace/tabs/tab-strip";
import {
  createTestTabPresentationResolver,
  createTestTabStripItem,
  DEFAULT_TEST_TAB_STRIP_PROPS,
} from "@/screens/workspace/tabs/tab-strip-test-fixture";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// The strip reads no data; the shortcut hints on its buttons need the app keybindings.
const queryClient = new QueryClient();

const resolveTestPresentation = createTestTabPresentationResolver();

const container = document.createElement("div");
container.style.width = "600px";
document.body.appendChild(container);
const root = createRoot(container);
afterEach(async () => {
  container.style.width = "600px";
  await act(async () => root.render(null));
});

async function renderStrip(
  ids: string[],
  overrides: Partial<TabStripProps> = {},
  events?: Pick<React.ComponentProps<typeof DndContext>, "onDragOver" | "onDragEnd">,
) {
  const width = overrides.availableWidth ?? 600;
  container.style.width = `${width}px`;
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <PortalProvider>
              <DragScope enabled={overrides.externalDndContext} {...events}>
                <TabStrip
                  {...DEFAULT_TEST_TAB_STRIP_PROPS}
                  tabs={ids.map((id) => createTestTabStripItem(id, id === "c"))}
                  resolvePresentation={resolveTestPresentation}
                  availableWidth={width}
                  {...overrides}
                />
              </DragScope>
            </PortalProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });
  await expect.element(page.getByTestId(`workspace-tab-${ids[0]}`)).toBeVisible();
}

const chip = (id: string) => page.getByTestId(`workspace-tab-${id}`);
const closeButton = (id: string) => page.getByTestId(`workspace-new-tab-close-${id}`);
/** Whether the close button is drawn and takes the pointer; it stays mounted while hidden. */
function isCloseShown(id: string): boolean {
  const button = closeButton(id).element();
  const { x, y, width, height } = button.getBoundingClientRect();
  return (
    button.checkVisibility({ opacityProperty: true }) &&
    button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
  );
}

describe("TabStrip", () => {
  it("draws the tabs it is given and reports selection and close by tab id", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    await renderStrip(["a", "b", "c"], { onSelect, onClose });

    await expect.element(chip("b")).toHaveTextContent("Tab b");
    await expect.element(chip("b")).toHaveAttribute("aria-selected", "false");
    await expect.element(chip("c")).toHaveAttribute("aria-selected", "true");

    await chip("b").click();
    expect(onSelect.mock.calls).toEqual([["b"]]);

    await userEvent.hover(chip("a"));
    await closeButton("a").click();
    expect(onClose.mock.calls).toEqual([["a"]]);
    expect(onSelect.mock.calls).toEqual([["b"]]);
  });

  it("shows the close control of the hovered tab, including while the pointer is on it", async () => {
    await renderStrip(["a", "b", "c"]);
    await userEvent.hover(chip("a"));
    await expect.poll(() => isCloseShown("a")).toBe(true);
    expect(isCloseShown("b")).toBe(false);

    await userEvent.hover(closeButton("a"));
    await expect.poll(() => isCloseShown("a")).toBe(true);

    await userEvent.hover(chip("b"));
    await expect.poll(() => isCloseShown("b")).toBe(true);
    expect(isCloseShown("a")).toBe(false);
  });

  it("renders only the affected tabs when the active tab changes in a shared drag scope", async () => {
    const ids = ["a", "b", "c"];
    const tabs = ids.map((id) => createTestTabStripItem(id, false).tab);
    const withActive = (activeId: string) =>
      tabs.map((tab) => ({ tab, isActive: tab.tabId === activeId, isClosing: false }));
    const rendered: string[] = [];
    const resolvePresentation: TabStripProps["resolvePresentation"] = (tab, render) => {
      rendered.push(tab.tabId);
      return resolveTestPresentation(tab, render);
    };
    const overrides = { paneId: "pane", externalDndContext: true, resolvePresentation };
    await renderStrip(ids, { ...overrides, tabs: withActive("c") });

    rendered.length = 0;
    await renderStrip(ids, { ...overrides, tabs: withActive("b") });
    await expect.element(chip("b")).toHaveAttribute("aria-selected", "true");
    expect(rendered.sort()).toEqual(["b", "c"]);
  });

  it("caps long titles at 160px, shrinks mixed titles within a fitting pane, and scrolls below the minimum fit boundary", async () => {
    const resolvePresentation = createTestTabPresentationResolver({
      short: "Hi",
      longA: "Performance Lead workspace switching blank frame investigation",
      longB: "Security Lead workspace audit and verification notes",
    });
    const ids = ["short", "longA", "longB"];
    const row = () => page.getByTestId("workspace-tabs-row").element();
    const scroll = () => page.getByTestId("workspace-tabs-scroll").element();
    const addButton = () => page.getByTestId("workspace-new-tab-button").element();

    // 1. Wide pane: short chip stays near its natural width (>= 64, < 160), long chips cap at 160,
    // and the inline add button fits inside the row with zero horizontal overflow.
    await renderStrip(ids, { resolvePresentation, availableWidth: 600 });
    const wideShort = chip("short").element().getBoundingClientRect().width;
    const wideLongA = chip("longA").element().getBoundingClientRect().width;
    const wideLongB = chip("longB").element().getBoundingClientRect().width;
    expect(wideShort).toBeGreaterThanOrEqual(63.5);
    expect(wideShort).toBeLessThan(120);
    expect(wideLongA).toBeLessThanOrEqual(160.5);
    expect(wideLongA).toBeGreaterThanOrEqual(155);
    expect(wideLongB).toBeLessThanOrEqual(160.5);
    expect(addButton().getBoundingClientRect().right).toBeLessThanOrEqual(
      row().getBoundingClientRect().right + 1,
    );
    expect(scroll().scrollWidth).toBeLessThanOrEqual(scroll().clientWidth + 1);

    // 2. Tight fitting pane (3 tabs >= 64px each + gaps + inline add): long chips shrink
    // proportionally while staying >= 64px, and the inline add button stays inside the row.
    await renderStrip(ids, { resolvePresentation, availableWidth: 320 });
    const tightShort = chip("short").element().getBoundingClientRect().width;
    const tightLongA = chip("longA").element().getBoundingClientRect().width;
    const tightLongB = chip("longB").element().getBoundingClientRect().width;
    expect(tightShort).toBeGreaterThanOrEqual(63.5);
    expect(tightLongA).toBeGreaterThanOrEqual(63.5);
    expect(tightLongA).toBeLessThan(150);
    expect(tightLongB).toBeGreaterThanOrEqual(63.5);
    expect(tightLongB).toBeLessThan(150);
    expect(addButton().getBoundingClientRect().right).toBeLessThanOrEqual(
      row().getBoundingClientRect().right + 1,
    );
    expect(scroll().scrollWidth).toBeLessThanOrEqual(scroll().clientWidth + 1);

    // 3. Below minimum fit boundary (200px for 3 tabs): switches to horizontal scroll at natural
    // widths and keeps the add button reachable in the toolbar.
    await renderStrip(ids, { resolvePresentation, availableWidth: 200 });
    expect(scroll().scrollWidth).toBeGreaterThan(scroll().clientWidth);
    expect(chip("longA").element().getBoundingClientRect().width).toBeGreaterThanOrEqual(155);
    expect(addButton().getBoundingClientRect().right).toBeLessThanOrEqual(
      row().getBoundingClientRect().right + 1,
    );
    await expect.element(page.getByTestId("workspace-new-tab-button")).toBeVisible();
  });
});

const tabCollision: CollisionDetection = (args) =>
  args.pointerCoordinates ? pointerWithin(args) : closestCenter(args);

function DragScope({
  enabled,
  children,
  ...events
}: React.ComponentProps<typeof DndContext> & { enabled?: boolean }) {
  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  return enabled ? (
    <DndContext sensors={sensors} collisionDetection={tabCollision} {...events}>
      {children}
    </DndContext>
  ) : (
    children
  );
}

it("drops a dragged tab on its neighbor after resizing the rail", async () => {
  const ids = ["a", "b", "c"];
  const resolvePresentation = createTestTabPresentationResolver({
    a: "A long tab title to shrink",
    b: "Another long tab title to shrink",
  });
  const drops: string[] = [];
  let targetId: string | undefined;
  const events = {
    onDragOver: ({ over }: DragOverEvent) => {
      targetId = over?.data.current?.tabId;
    },
    onDragEnd: ({ over }: DragEndEvent) => drops.push(over?.data.current?.tabId),
  };
  const render = (availableWidth: number) =>
    renderStrip(
      ids,
      { paneId: "pane", externalDndContext: true, resolvePresentation, availableWidth },
      events,
    );
  await render(800);
  const pointer = (target: EventTarget, type: string, x: number) =>
    act(() => {
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: chip("a").element().getBoundingClientRect().top + 10,
        }),
      );
    });
  pointer(chip("a").element(), "pointerdown", 10);
  await expect.poll(() => targetId).toBe("a");
  // Drag-over can precede the initial ResizeObserver delivery. Resize only after that batch.
  await new Promise<void>((resolve) => {
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      resolve();
    });
    observer.observe(chip("b").element());
  });
  const left = () => chip("b").element().getBoundingClientRect().left;
  const before = left();
  await render(280);
  expect(left()).toBeLessThan(before);
  const target = left() + chip("b").element().getBoundingClientRect().width / 2;
  pointer(document, "pointermove", target);
  await expect.poll(() => targetId).toBe("b");
  pointer(document, "pointerup", target);
  await expect.poll(() => drops).toEqual(["b"]);
});

it("moves the keyboard drag target to the next tab on ArrowRight", async () => {
  let targetId: string | undefined;
  await renderStrip(
    ["a", "b", "c"],
    { externalDndContext: true, paneId: "pane", availableWidth: 800 },
    {
      onDragOver: ({ over }) => {
        targetId = over?.data.current?.tabId;
      },
    },
  );
  act(() => (chip("a").element() as HTMLElement).focus());
  await userEvent.keyboard("[Space]");
  await expect.poll(() => targetId).toBe("a");
  await userEvent.keyboard("[ArrowRight]");
  await expect.poll(() => targetId).toBe("b");
  await userEvent.keyboard("[Escape]");
});
