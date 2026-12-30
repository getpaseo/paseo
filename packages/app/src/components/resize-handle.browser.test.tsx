import React, { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dimensions, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { TreeRail } from "@/components/tree-rail";
import {
  createPointerCapabilitiesSource,
  PointerCapabilitiesProvider,
} from "@/hooks/pointer-capabilities";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { ExplorerFrame } from "@/screens/workspace/explorer-sidebar/frame";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { mouse, nextFrames, resizeTo } from "@/test/resize";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { SplitNode } from "@/stores/workspace-layout-store";
import { SplitLayout } from "./split-layout";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// The test theme's colours, as the browser reports them.
const FOREGROUND = "rgb(17, 17, 17)";
const BORDER = "rgb(228, 228, 231)";
const HIGHLIGHT_DELAY_MS = 100;

const FILL = { flex: 1 };
const ROW = { flexDirection: "row", height: 300 } as const;
const COLUMNS: SplitNode = {
  kind: "group",
  group: {
    id: "columns",
    direction: "horizontal",
    sizes: [0.5, 0.5],
    children: ["left", "right"].map((id) => ({
      kind: "pane",
      pane: { id, tabIds: [], focusedTabId: null, hidden: false },
    })),
  },
};
const EXPLORER_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: false,
  leadingPreferredWidth: 320,
  trailingWantedOpen: true,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: false,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: false,
  consumesWideTopInset: true,
};

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await page.viewport(1200, 600);
  await expect.poll(() => Dimensions.get("window").width).toBe(1200);
  useWorkspaceLayoutStore.setState({ explorerSidebarWidthByWorkspace: {} });
  useWorkspaceLayoutStore.getState().showExplorerSidebar("workspace");
  host = document.createElement("div");
  host.style.cssText = "position: fixed; top: 0; left: 0; width: 1200px; height: 300px;";
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await userEvent.unhover(document.body);
  act(() => root.unmount());
  host.remove();
});

function ignore() {}

function renderPane(paneId: string) {
  return <div data-testid={`pane-${paneId}`}>{paneId}</div>;
}

const SPLIT = (
  <View style={ROW}>
    <SplitLayout
      root={COLUMNS}
      savedSizes={undefined}
      maximizedPaneId={null}
      windowChromeCorners="none"
      availableWidth={1200}
      renderPane={renderPane}
      onResize={ignore}
    />
  </View>
);

const EXPLORER = (
  <ViewportProvider>
    <ShellLayoutProvider intent={EXPLORER_INTENT} reconcileOverlayStore={false}>
      <MobilePanelsProvider>
        <View style={ROW}>
          <View role="main" style={FILL} />
          <ExplorerFrame isWorkspaceActive persistenceKey="workspace">
            <View testID="panel-content" style={FILL} />
          </ExplorerFrame>
        </View>
      </MobilePanelsProvider>
    </ShellLayoutProvider>
  </ViewportProvider>
);

const TREE_RAIL = (
  <View style={ROW}>
    <TreeRail testID="rail" width={220} onWidthChange={ignore}>
      <View style={FILL} />
      <View testID="panel-content" style={FILL} />
    </TreeRail>
  </View>
);

interface Surface {
  name: string;
  node: React.ReactElement;
  handle: string;
  highlight: string;
}

const SURFACES: Surface[] = [
  {
    name: "split divider",
    node: SPLIT,
    handle: "workspace-split-resize-handle",
    highlight: "workspace-split-resize-handle-highlight",
  },
  {
    name: "Explorer sidebar",
    node: EXPLORER,
    handle: "workspace-explorer-sidebar-resize-handle",
    highlight: "workspace-explorer-sidebar-resize-handle-highlight",
  },
  {
    name: "diff tree rail",
    node: TREE_RAIL,
    handle: "rail-resize-handle",
    highlight: "rail-resize-handle-highlight",
  },
];

async function mount(node: React.ReactElement) {
  await act(async () => root.render(node));
}

function find(testId: string): HTMLElement {
  const element = host.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!element) throw new Error(`Nothing rendered as ${testId}`);
  return element;
}

describe.each(SURFACES)("$name resize handle", ({ node, handle, highlight }) => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const opacity = () => getComputedStyle(find(highlight)).opacity;
  const elapse = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  it("shows a 1px foreground line once the pointer has rested on it", async () => {
    await mount(node);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(opacity()).toBe("0");

    await act(() => userEvent.hover(find(handle)));
    await elapse(HIGHLIGHT_DELAY_MS - 1);
    expect(opacity()).toBe("0");
    await elapse(1);
    expect(opacity()).toBe("0.25");

    const line = find(highlight);
    expect(getComputedStyle(line).backgroundColor).toBe(FOREGROUND);
    expect(line.getBoundingClientRect().width).toBe(1);

    await act(() => userEvent.unhover(find(handle)));
    expect(opacity()).toBe("0");
  });

  it("stays unlit when the pointer only crosses it", async () => {
    await mount(node);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await act(() => userEvent.hover(find(handle)));
    await elapse(HIGHLIGHT_DELAY_MS / 2);
    await act(() => userEvent.unhover(find(handle)));
    await elapse(HIGHLIGHT_DELAY_MS);

    expect(opacity()).toBe("0");
  });

  it("lights up and goes out without adding or removing views", async () => {
    await mount(node);
    const atRest = find(highlight);
    const childListChanges: MutationRecord[] = [];
    const observer = new MutationObserver((records) => childListChanges.push(...records));
    observer.observe(host, { childList: true, subtree: true });

    await act(() => userEvent.hover(find(handle)));
    await expect.poll(opacity).toBe("0.25");
    await act(() => userEvent.unhover(find(handle)));
    await expect.poll(opacity).toBe("0");

    observer.disconnect();
    expect(childListChanges).toEqual([]);
    expect(find(highlight)).toBe(atRest);
  });
});

describe.each([
  {
    name: "Explorer sidebar",
    node: EXPLORER,
    handle: "workspace-explorer-sidebar-resize-handle",
    width: 320,
  },
  { name: "diff tree rail", node: TREE_RAIL, handle: "rail-resize-handle", width: 220 },
])("docked $name", ({ node, handle, width }) => {
  it("draws a 1px idle divider over its edge and keeps the content at full width", async () => {
    await mount(node);

    const content = find("panel-content").getBoundingClientRect();
    const divider = find("dock-divider-left");
    const line = divider.getBoundingClientRect();
    expect(getComputedStyle(divider).backgroundColor).toBe(BORDER);
    expect({ x: line.x, width: line.width }).toEqual({ x: content.x, width: 1 });
    expect(content.width).toBe(width);
  });

  it("takes a press at its grip and highlights beside the divider", async () => {
    await mount(node);

    const grip = find(handle).getBoundingClientRect();
    const hit = document.elementFromPoint(grip.x + grip.width / 2, grip.y + grip.height / 2);
    expect(hit?.closest('[role="separator"]')).toBe(find(handle));
    const line = find("dock-divider-left").getBoundingClientRect();
    expect(find(`${handle}-highlight`).getBoundingClientRect().x).toBe(line.x + 1);
  });
});

/** The cursor the surface under a point shows, and whether that point is clear of the handle. */
function surfaceAt(x: number, y: number, handle: string) {
  const surface = document.elementFromPoint(x, y);
  if (!surface) throw new Error(`Nothing is at ${x},${y}`);
  const strip = find(handle).getBoundingClientRect();
  return {
    cursor: getComputedStyle(surface).cursor,
    offHandle: x < strip.left || x > strip.right,
  };
}

// Each drags far enough past a width limit that the handle stops and the pointer carries on.
describe.each(SURFACES)("dragging the $name", ({ name, node, handle }) => {
  const pastTheLimit = name === "Explorer sidebar" ? 1190 : 10;

  it("shows the resize cursor wherever the pointer goes, until release", async () => {
    await mount(node);
    const grip = find(handle).getBoundingClientRect();
    const x = grip.x + grip.width / 2;
    const y = grip.y + grip.height / 2;
    const atRest = surfaceAt(pastTheLimit, y, handle).cursor;
    expect(atRest).not.toBe("col-resize");

    await mouse("mouseMoved", x, y, 0);
    await mouse("mousePressed", x, y);
    await mouse("mouseMoved", x + Math.sign(pastTheLimit - x) * 10, y);
    await mouse("mouseMoved", pastTheLimit, y);
    await expect
      .poll(() => surfaceAt(pastTheLimit, y, handle))
      .toEqual({ cursor: "col-resize", offHandle: true });
    await mouse("mouseReleased", pastTheLimit, y);

    await expect.poll(() => surfaceAt(pastTheLimit, y, handle).cursor).toBe(atRest);
  });
});

describe.each([
  // The tree's scrollbar runs along the rail's edge, so its strip leaves half of it uncovered.
  { name: "diff tree rail", node: TREE_RAIL, handle: "rail-resize-handle", width: 5 },
  {
    name: "Explorer sidebar",
    node: EXPLORER,
    handle: "workspace-explorer-sidebar-resize-handle",
    width: 10,
  },
])("$name grab strip", ({ node, handle, width }) => {
  it(`is ${width}px wide`, async () => {
    await mount(node);

    expect(find(handle).getBoundingClientRect().width).toBe(width);
  });
});

it.each([
  { startup: "no pointer", touch: false, secondaryMouse: false },
  { startup: "only a touchscreen", touch: true, secondaryMouse: false },
  { startup: "a tablet with a mouse", touch: true, secondaryMouse: true },
])(
  "lets a mouse resize Explorer after starting with $startup",
  async ({ touch, secondaryMouse }) => {
    const source = createPointerCapabilitiesSource((query) => {
      const matches =
        (touch && query.includes("coarse")) ||
        (secondaryMouse && query.includes("any-pointer: fine"));
      return window.matchMedia(matches ? "all" : "not all");
    }, window);
    await mount(
      <PointerCapabilitiesProvider value={source}>{EXPLORER}</PointerCapabilitiesProvider>,
    );

    const panel = find("panel-content");
    const { left, top, width } = panel.getBoundingClientRect();
    const x = left + 3;
    const y = top + 40;
    const cursor = () => surfaceAt(x, y, "workspace-explorer-sidebar-resize-handle").cursor;
    expect(cursor() === "col-resize").toBe(!touch);
    await act(() => userEvent.hover(panel));
    if (touch) expect(source.getSnapshot().finePointer).toBe(false);
    await mouse("mouseMoved", x, y, 0);
    await expect.poll(cursor).toBe("col-resize");
    await mouse("mousePressed", x, y);
    try {
      await mouse("mouseMoved", x - 15, y);
      await mouse("mouseMoved", x - 80, y);
      await expect.poll(() => panel.getBoundingClientRect().width).toBe(width + 80);
    } finally {
      await mouse("mouseReleased", x - 80, y);
    }
  },
);

describe("split divider", () => {
  it("is a 1px line in the border colour at rest", async () => {
    await mount(SPLIT);

    const divider = find("workspace-split-resize-handle");
    expect(divider.getBoundingClientRect().width).toBe(1);
    expect(getComputedStyle(divider).backgroundColor).toBe(BORDER);
  });

  it("undoes a horizontal document scroll during a drag without a pointer move", async () => {
    await mount(SPLIT);
    const grip = find("workspace-split-resize-handle").getBoundingClientRect();
    const x = grip.x + grip.width / 2;
    const y = grip.y + grip.height / 2;
    // Programmatic overflow simulates Chrome scrolling the document during a drag.
    const overflow = document.createElement("div");
    overflow.style.cssText = "position: absolute; left: 0; width: 200vw; height: 1px";
    document.body.appendChild(overflow);
    try {
      await mouse("mouseMoved", x, y, 0);
      await mouse("mousePressed", x, y);
      try {
        window.scrollTo(80, 0);
        expect(window.scrollX).toBe(80);
        await expect.poll(() => window.scrollX).toBe(0);
      } finally {
        await mouse("mouseReleased", x, y);
      }
      window.scrollTo(80, 0);
      await nextFrames();
      expect(window.scrollX).toBe(80);
    } finally {
      window.scrollTo(0, 0);
      overflow.remove();
    }
  });
});

describe("diff tree rail inside a resizing pane", () => {
  it("does not commit React while its width is not the one that has to give", async () => {
    const onCommit = vi.fn();
    await mount(
      <Profiler id="rail" onRender={onCommit}>
        {TREE_RAIL}
      </Profiler>,
    );
    const rail = find("rail-tree");
    await act(() => resizeTo(host, 1200));
    onCommit.mockClear();

    // A neighbouring sidebar drag narrows the pane a few pixels at a time.
    for (const width of [1100, 1000, 900, 800, 700, 600]) {
      await act(() => resizeTo(host, width));
    }
    expect(rail.getBoundingClientRect().width).toBe(220);
    expect(onCommit).not.toHaveBeenCalled();

    // Once the content would fall under its minimum the rail gives way.
    host.style.width = "420px";
    await expect.poll(() => rail.getBoundingClientRect().width).toBe(180);
    host.style.width = "900px";
    await expect.poll(() => rail.getBoundingClientRect().width).toBe(220);
  });
});
