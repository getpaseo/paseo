import React, { act, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Text, View } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { page } from "vitest/browser";
import { useAnimatedRef, useSharedValue } from "react-native-reanimated";
import { PopoverFrame } from "./autocomplete-popover/internal/frame.web";
import {
  FloatingPanelPortalHost,
  FloatingPanelPortalHostNameProvider,
} from "./floating-panel-portal";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "./hover-card";
import { AnchoredSurface } from "./menu/menu-overlay";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 1200, height: 800 },
  insets: { top: 0, left: 0, right: 0, bottom: 0 },
};

const NOOP = () => {};

const ROW_FULL = {
  display: "flex",
  flexDirection: "row",
  width: "100%",
  height: "100%",
} as const;
const RELATIVE_ROW_FULL = {
  position: "relative",
  flex: 1,
  display: "flex",
  flexDirection: "row",
  height: "100%",
} as const;
const RELATIVE_FULL = { position: "relative", width: "100%", height: "100%" } as const;
const RELATIVE_FLEX_ROW_FULL = {
  position: "relative",
  width: "100%",
  height: "100%",
  display: "flex",
  flexDirection: "row",
} as const;
const CENTER_BOTTOM_COL = {
  flex: 1,
  display: "flex",
  flexDirection: "column",
  justifyContent: "flex-end",
  alignItems: "center",
  paddingBottom: 40,
} as const;
const COMPOSER_BOTTOM_COL = {
  flex: 1,
  display: "flex",
  flexDirection: "column",
  justifyContent: "flex-end",
  alignItems: "center",
  paddingBottom: 32,
} as const;
const TOOLBAR_ROW = {
  width: 420,
  display: "flex",
  flexDirection: "row",
  justifyContent: "flex-end",
  alignItems: "center",
  gap: 8,
} as const;
const TRIGGER_STYLE = { width: 28, height: 28, backgroundColor: "#333" } as const;
const HOVER_CARD_STYLE = { width: 260, height: 100 } as const;
const SIBLING_STYLE = { width: 64, height: 28, flexShrink: 0 } as const;
const OVERLAP_TRIGGER_WRAPPER = { position: "absolute", left: 400, top: 300 } as const;
const OVERLAP_TRIGGER_STYLE = { width: 28, height: 28 } as const;
const OVERLAP_CARD_STYLE = { width: 240, height: 80 } as const;
const HIDDEN_STYLE = { display: "none" } as const;
const MENU_COLUMN = { flex: 1, paddingTop: 120, paddingLeft: 60 } as const;
const MENU_ANCHOR_STYLE = { width: 100, height: 32, marginBottom: 40 } as const;
const MENU_BODY_STYLE = { height: 60 } as const;
const TOOLTIP_ANCHOR_STYLE = { width: 60, height: 24 } as const;
const COMPOSER_ANCHOR_STYLE = { width: 360, height: 48 } as const;
const PORTAL_LAYER_STYLE = { position: "absolute", inset: 0, pointerEvents: "none" } as const;
const INITIAL_ANCHOR_AT_REST = { x: 0, y: 0, width: 360, height: 48, hostHeight: 700 } as const;
const AUTOCOMPLETE_BODY_STYLE = { height: 80 } as const;
const CLIPPED_SCROLL_BOX = {
  width: 300,
  height: 120,
  overflow: "hidden",
  position: "relative",
  display: "flex",
  alignItems: "center",
  marginLeft: 200,
  marginTop: 320,
} as const;
const CLIPPED_TRIGGER_STYLE = { width: 80, height: 32, flexShrink: 0 } as const;
const CLIPPED_SPACER_BASE = 260;

const activeCleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  await page.viewport(1200, 800);
});

afterEach(async () => {
  while (activeCleanups.length > 0) {
    await activeCleanups.pop()?.();
  }
});

async function mountInBrowser(element: React.ReactElement) {
  const container = document.createElement("div");
  container.style.cssText =
    "position:fixed;inset:0;width:100vw;height:100vh;margin:0;padding:0;overflow:hidden;";
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<SafeAreaProvider initialMetrics={INITIAL_METRICS}>{element}</SafeAreaProvider>);
  });
  const cleanup = async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  };
  activeCleanups.push(cleanup);
  return { container, cleanup };
}

async function waitForLayoutSettled(frames = 4): Promise<void> {
  for (let i = 0; i < frames; i++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
}

async function waitForCondition(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  throw new Error("Timed out waiting for anchored surface layout update");
}

function getRequiredRect(selector: string): DOMRect {
  const el = document.querySelector(selector);
  if (!el) throw new Error(`Missing element for selector ${selector}`);
  return el.getBoundingClientRect();
}

function SidebarSpacer({ width }: { width: number }) {
  const style = useMemo(() => ({ width, flexShrink: 0, height: "100%" }) as const, [width]);
  if (width <= 0) return null;
  return <div style={style} />;
}

let cardContentRenders = 0;

function MeterToolbar({ showRightSibling }: { showRightSibling: boolean }) {
  return (
    <div style={CENTER_BOTTOM_COL}>
      <div style={TOOLBAR_ROW}>
        <HoverCard>
          <HoverCardTrigger focusable accessibilityLabel="Context meter">
            <View testID="test-trigger" style={TRIGGER_STYLE} />
          </HoverCardTrigger>
          <HoverCardContent
            placement="top"
            offset={8}
            testID="test-hover-card"
            style={HOVER_CARD_STYLE}
          >
            <RenderCountingContent />
          </HoverCardContent>
        </HoverCard>
        {showRightSibling ? <div style={SIBLING_STYLE} /> : null}
      </div>
    </div>
  );
}

function RenderCountingContent() {
  cardContentRenders += 1;
  return <Text>Context details</Text>;
}

describe("useAnchorLayoutObserver across anchored surfaces", () => {
  test("HoverCard follows left sidebar toggle, right explorer toggle (unchanged host size), toolbar sibling shifts, and viewport resize", async () => {
    let setLeftSidebarWidth!: (width: number) => void;
    let setRightExplorerWidth!: (width: number) => void;
    let setShowRightSibling!: (show: boolean) => void;
    cardContentRenders = 0;

    function WorkspaceFixture() {
      const [leftSidebarWidth, _setLeft] = useState(0);
      const [rightExplorerWidth, _setRight] = useState(0);
      const [showRightSibling, _setSibling] = useState(false);
      setLeftSidebarWidth = _setLeft;
      setRightExplorerWidth = _setRight;
      setShowRightSibling = _setSibling;

      return (
        <PortalProvider shouldAddRootHost={false}>
          <div style={ROW_FULL}>
            <SidebarSpacer width={leftSidebarWidth} />
            <div style={RELATIVE_ROW_FULL}>
              <FloatingPanelPortalHostNameProvider hostName="workspace-host">
                <MeterToolbar showRightSibling={showRightSibling} />
                <SidebarSpacer width={rightExplorerWidth} />
              </FloatingPanelPortalHostNameProvider>
              <FloatingPanelPortalHost name="workspace-host" />
            </div>
          </div>
        </PortalProvider>
      );
    }

    await mountInBrowser(<WorkspaceFixture />);

    const triggerEl = document.querySelector('[data-testid="test-trigger"]')?.parentElement;
    if (!triggerEl) throw new Error("Trigger wrapper missing");
    await act(async () => {
      triggerEl.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    await waitForLayoutSettled();

    const assertCenteredAndClamped = () => {
      const triggerRect = getRequiredRect('[data-testid="test-trigger"]');
      const cardRect = getRequiredRect('[data-testid="test-hover-card"]');
      const triggerCenter = triggerRect.x + triggerRect.width / 2;
      const expectedLeft = Math.max(
        8,
        Math.min(window.innerWidth - cardRect.width - 8, triggerCenter - cardRect.width / 2),
      );
      expect(Math.abs(cardRect.left - expectedLeft)).toBeLessThan(2);
      expect(cardRect.right).toBeLessThanOrEqual(window.innerWidth - 8 + 1);
      expect(Math.abs(triggerRect.top - cardRect.bottom - 8)).toBeLessThan(2);
    };

    assertCenteredAndClamped();

    // 1. Open left sidebar (shifts workspace host right + shrinks its width).
    const initialTriggerX = getRequiredRect('[data-testid="test-trigger"]').x;
    await act(async () => setLeftSidebarWidth(280));
    await waitForCondition(() => {
      const t = getRequiredRect('[data-testid="test-trigger"]');
      const c = getRequiredRect('[data-testid="test-hover-card"]');
      const expectedLeft = Math.max(
        8,
        Math.min(window.innerWidth - c.width - 8, t.x + t.width / 2 - c.width / 2),
      );
      return t.x !== initialTriggerX && Math.abs(c.left - expectedLeft) < 2;
    });
    assertCenteredAndClamped();

    // 2. Open right explorer sidebar inside the SAME portal host (host keeps its exact size).
    const afterLeftTriggerX = getRequiredRect('[data-testid="test-trigger"]').x;
    await act(async () => setRightExplorerWidth(220));
    await waitForCondition(() => {
      const t = getRequiredRect('[data-testid="test-trigger"]');
      const c = getRequiredRect('[data-testid="test-hover-card"]');
      const expectedLeft = Math.max(
        8,
        Math.min(window.innerWidth - c.width - 8, t.x + t.width / 2 - c.width / 2),
      );
      return t.x !== afterLeftTriggerX && Math.abs(c.left - expectedLeft) < 2;
    });
    assertCenteredAndClamped();

    // 3. Let the move observer settle at rest, then mount a sibling inside the fixed-width row.
    await waitForLayoutSettled(4);
    const afterExplorerTriggerX = getRequiredRect('[data-testid="test-trigger"]').x;
    await act(async () => setShowRightSibling(true));
    await waitForCondition(() => {
      const t = getRequiredRect('[data-testid="test-trigger"]');
      const c = getRequiredRect('[data-testid="test-hover-card"]');
      const expectedLeft = Math.max(
        8,
        Math.min(window.innerWidth - c.width - 8, t.x + t.width / 2 - c.width / 2),
      );
      return t.x !== afterExplorerTriggerX && Math.abs(c.left - expectedLeft) < 2;
    });
    assertCenteredAndClamped();

    // 4. Resize the browser viewport while the card stays open.
    const rendersBeforeViewportResize = cardContentRenders;
    const afterSiblingTriggerX = getRequiredRect('[data-testid="test-trigger"]').x;
    await page.viewport(960, 720);
    await waitForCondition(() => {
      const t = getRequiredRect('[data-testid="test-trigger"]');
      const c = getRequiredRect('[data-testid="test-hover-card"]');
      const expectedLeft = Math.max(
        8,
        Math.min(window.innerWidth - c.width - 8, t.x + t.width / 2 - c.width / 2),
      );
      return t.x !== afterSiblingTriggerX && Math.abs(c.left - expectedLeft) < 2;
    });
    assertCenteredAndClamped();
    // HoverCardSurface repositioning must stay isolated from its child content subtree.
    expect(cardContentRenders).toBe(rendersBeforeViewportResize);
  });

  test("HoverCard keeps its own surface ref when an overlapping hidden PortalHost shares the host name", async () => {
    function OverlappingHostFixture() {
      return (
        <PortalProvider shouldAddRootHost={false}>
          <div style={RELATIVE_FULL}>
            <FloatingPanelPortalHostNameProvider hostName="shared-host">
              <div style={OVERLAP_TRIGGER_WRAPPER}>
                <HoverCard>
                  <HoverCardTrigger focusable accessibilityLabel="Shared trigger">
                    <View testID="overlap-trigger" style={OVERLAP_TRIGGER_STYLE} />
                  </HoverCardTrigger>
                  <HoverCardContent
                    placement="top"
                    offset={8}
                    testID="overlap-card"
                    style={OVERLAP_CARD_STYLE}
                  >
                    <Text>Visible details</Text>
                  </HoverCardContent>
                </HoverCard>
              </div>
            </FloatingPanelPortalHostNameProvider>
            <FloatingPanelPortalHost name="shared-host" />
            <div style={HIDDEN_STYLE}>
              <FloatingPanelPortalHost name="shared-host" />
            </div>
          </div>
        </PortalProvider>
      );
    }

    await mountInBrowser(<OverlappingHostFixture />);
    const triggerWrapper = document.querySelector('[data-testid="overlap-trigger"]')?.parentElement;
    if (!triggerWrapper) throw new Error("Trigger wrapper missing");
    await act(async () => {
      triggerWrapper.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    await waitForLayoutSettled();

    const triggerRect = getRequiredRect('[data-testid="overlap-trigger"]');
    const visibleCard = Array.from(document.querySelectorAll('[data-testid="overlap-card"]')).find(
      (el) => el.getBoundingClientRect().width > 0,
    );
    expect(visibleCard).toBeDefined();
    const cardRect = visibleCard!.getBoundingClientRect();
    const expectedLeft = triggerRect.x + (triggerRect.width - cardRect.width) / 2;
    expect(Math.abs(cardRect.left - expectedLeft)).toBeLessThan(2);
  });

  test("AnchoredSurface (Menu) and Tooltip follow when an ancestor sidebar toggles", async () => {
    let setSidebarWidth!: (width: number) => void;

    function MenuAndTooltipFixture() {
      const [sidebarWidth, _setSidebarWidth] = useState(0);
      setSidebarWidth = _setSidebarWidth;
      const menuAnchorRef = useRef<View>(null);

      return (
        <div style={ROW_FULL}>
          <SidebarSpacer width={sidebarWidth} />
          <div style={MENU_COLUMN}>
            <View ref={menuAnchorRef} testID="menu-anchor" style={MENU_ANCHOR_STYLE} />
            <AnchoredSurface
              open
              onClose={NOOP}
              anchorRect={null}
              anchorRef={menuAnchorRef}
              side="bottom"
              align="start"
              offset={4}
              width={180}
              backdrop={false}
              testID="anchored-menu"
            >
              <View style={MENU_BODY_STYLE}>
                <Text>Menu item</Text>
              </View>
            </AnchoredSurface>

            <Tooltip open delayDuration={0}>
              <TooltipTrigger>
                <View testID="tooltip-anchor" style={TOOLTIP_ANCHOR_STYLE} />
              </TooltipTrigger>
              <TooltipContent side="bottom" align="start" offset={6} testID="anchored-tooltip">
                <Text>Tip</Text>
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
      );
    }

    await mountInBrowser(<MenuAndTooltipFixture />);
    await waitForCondition(() => {
      const menu = document.querySelector('[data-testid="anchored-menu"]')?.getBoundingClientRect();
      const tip = document
        .querySelector('[data-testid="anchored-tooltip"]')
        ?.getBoundingClientRect();
      return Boolean(menu && menu.left > 0 && tip && tip.left > 0);
    });

    const beforeMenuAnchor = getRequiredRect('[data-testid="menu-anchor"]');
    const beforeMenu = getRequiredRect('[data-testid="anchored-menu"]');
    expect(Math.abs(beforeMenu.left - beforeMenuAnchor.left)).toBeLessThan(2);

    await act(async () => setSidebarWidth(240));

    await waitForCondition(() => {
      const menuAnchor = getRequiredRect('[data-testid="menu-anchor"]');
      const menu = getRequiredRect('[data-testid="anchored-menu"]');
      const tipAnchor = getRequiredRect('[data-testid="tooltip-anchor"]');
      const tip = getRequiredRect('[data-testid="anchored-tooltip"]');
      return (
        menuAnchor.left > beforeMenuAnchor.left + 200 &&
        Math.abs(menu.left - menuAnchor.left) < 2 &&
        Math.abs(tip.left - tipAnchor.left) < 2
      );
    });
  });

  test("AutocompletePopover PopoverFrame follows when a right explorer sidebar opens while the composer stays at maxWidth", async () => {
    let setExplorerWidth!: (width: number) => void;

    function AutocompleteFixture() {
      const [explorerWidth, _setExplorerWidth] = useState(0);
      setExplorerWidth = _setExplorerWidth;
      const anchorRef = useAnimatedRef<View>();
      const reservedLift = useSharedValue(0);

      return (
        <div style={RELATIVE_FLEX_ROW_FULL}>
          <div style={COMPOSER_BOTTOM_COL}>
            <View ref={anchorRef} testID="composer-anchor" style={COMPOSER_ANCHOR_STYLE} />
          </div>
          <SidebarSpacer width={explorerWidth} />
          <div style={PORTAL_LAYER_STYLE}>
            <PopoverFrame
              anchorRef={anchorRef}
              anchorAtRest={INITIAL_ANCHOR_AT_REST}
              reservedLift={reservedLift}
            >
              <View style={AUTOCOMPLETE_BODY_STYLE}>
                <Text>Slash items</Text>
              </View>
            </PopoverFrame>
          </div>
        </div>
      );
    }

    await mountInBrowser(<AutocompleteFixture />);
    await waitForLayoutSettled();

    const beforeComposer = getRequiredRect('[data-testid="composer-anchor"]');
    const beforePopover = getRequiredRect('[data-testid="composer-autocomplete-popover"]');
    expect(Math.abs(beforePopover.left - beforeComposer.left)).toBeLessThan(2);

    await act(async () => setExplorerWidth(260));

    await waitForCondition(() => {
      const composer = getRequiredRect('[data-testid="composer-anchor"]');
      const popover = getRequiredRect('[data-testid="composer-autocomplete-popover"]');
      return (
        composer.left < beforeComposer.left - 100 &&
        Math.abs(popover.left - composer.left) < 2 &&
        Math.abs(popover.width - composer.width) < 2
      );
    });
  });

  test("HoverCard still follows a partly clipped trigger when a sibling shifts it deeper into or out of an overflow-hidden container", async () => {
    let setSpacerWidth!: (width: number) => void;

    function ClippedTriggerFixture() {
      const [spacerWidth, _setSpacerWidth] = useState(CLIPPED_SPACER_BASE);
      setSpacerWidth = _setSpacerWidth;

      return (
        <PortalProvider shouldAddRootHost={false}>
          <div style={RELATIVE_ROW_FULL}>
            <FloatingPanelPortalHostNameProvider hostName="clipped-host">
              <div style={CLIPPED_SCROLL_BOX}>
                <SidebarSpacer width={spacerWidth} />
                <HoverCard>
                  <HoverCardTrigger focusable accessibilityLabel="Clipped trigger">
                    <View testID="clipped-trigger" style={CLIPPED_TRIGGER_STYLE} />
                  </HoverCardTrigger>
                  <HoverCardContent
                    placement="top"
                    offset={8}
                    testID="clipped-hover-card"
                    style={HOVER_CARD_STYLE}
                  >
                    <Text>Clipped card</Text>
                  </HoverCardContent>
                </HoverCard>
              </div>
            </FloatingPanelPortalHostNameProvider>
            <FloatingPanelPortalHost name="clipped-host" />
          </div>
        </PortalProvider>
      );
    }

    await mountInBrowser(<ClippedTriggerFixture />);

    const triggerEl = document.querySelector('[data-testid="clipped-trigger"]')?.parentElement;
    if (!triggerEl) throw new Error("Clipped trigger missing");
    await act(async () => {
      triggerEl.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });

    await waitForCondition(() => {
      const trigger = getRequiredRect('[data-testid="clipped-trigger"]');
      const card = getRequiredRect('[data-testid="clipped-hover-card"]');
      return Math.abs(card.left + card.width / 2 - (trigger.left + trigger.width / 2)) < 2;
    });

    // Wait several frames so observeElementMove settles through slack=0 -> slack=1 -> clipped arm.
    await waitForLayoutSettled();
    await waitForLayoutSettled();

    const initialTrigger = getRequiredRect('[data-testid="clipped-trigger"]');

    // Shift deeper into the right clip (no watched ancestor resizes; CLIPPED_SCROLL_BOX stays 300px).
    await act(async () => setSpacerWidth(CLIPPED_SPACER_BASE + 20));
    await waitForCondition(() => {
      const trigger = getRequiredRect('[data-testid="clipped-trigger"]');
      const card = getRequiredRect('[data-testid="clipped-hover-card"]');
      return (
        trigger.left > initialTrigger.left + 15 &&
        Math.abs(card.left + card.width / 2 - (trigger.left + trigger.width / 2)) < 2
      );
    });

    await waitForLayoutSettled();

    // Shift back out of the right clip (still partly clipped, visible ratio increases).
    await act(async () => setSpacerWidth(CLIPPED_SPACER_BASE - 20));
    await waitForCondition(() => {
      const trigger = getRequiredRect('[data-testid="clipped-trigger"]');
      const card = getRequiredRect('[data-testid="clipped-hover-card"]');
      return (
        trigger.left < initialTrigger.left - 15 &&
        Math.abs(card.left + card.width / 2 - (trigger.left + trigger.width / 2)) < 2
      );
    });
  });
});
