import React, { act, type ReactNode } from "react";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import Settings from "lucide-react-native/icons/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import {
  AdaptiveModalSheet,
  InlineHeaderView,
  SheetHeaderIconButton,
  SheetHeaderView,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { KeyboardRoot } from "@/keyboard";
import { ViewportProvider } from "@/shell-layout/viewport-provider";

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 1024, height: 768 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};

beforeEach(() => vi.stubGlobal("React", React));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function noop() {}

const LONG_TITLE =
  "A sheet title long enough to fill the whole header row on a phone and then some more";

const header: SheetHeader = {
  title: LONG_TITLE,
  actions: (
    <>
      <SheetHeaderIconButton icon={RotateCw} label="Refresh" onPress={noop} testID="refresh" />
      <SheetHeaderIconButton icon={Settings} label="Settings" onPress={noop} testID="settings" />
    </>
  ),
};

function mount(node: React.ReactNode) {
  container = document.createElement("div");
  container.style.width = "390px";
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(node));
}

function rectOf(testID: string): DOMRect {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`Nothing rendered as ${testID}`);
  return found.getBoundingClientRect();
}

/** Each button keeps its own width, follows the previous one and stays inside the row. */
function expectButtonsInRow(testIDs: string[]) {
  const row = container?.getBoundingClientRect();
  if (!row) throw new Error("Nothing mounted");
  const rects = testIDs.map(rectOf);
  for (const [index, rect] of rects.entries()) {
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.right).toBeLessThanOrEqual(row.right + 1);
    const previous = rects[index - 1];
    if (previous) expect(rect.left).toBeGreaterThanOrEqual(previous.right);
  }
}

describe("sheet header with a long title", () => {
  it("truncates the title and keeps the actions and Close in place", () => {
    mount(<SheetHeaderView header={header} onClose={noop} closeTestID="close" />);

    expectButtonsInRow(["refresh", "settings", "close"]);
  });

  it("does the same in the inline header", () => {
    mount(<InlineHeaderView header={header} />);

    expectButtonsInRow(["refresh", "settings"]);
  });
});

const BOUNDED_HEADER: SheetHeader = { title: "Bounded sheet" };
const AUTO_HEADER: SheetHeader = { title: "Auto-sized sheet" };
const FLEX_CHILD_STYLE = { flex: 1, minHeight: 0 } as const;
const INTRINSIC_CHILD_STYLE = { height: 60 } as const;

function SheetProviders({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider initialMetrics={SAFE_AREA}>
        <ViewportProvider>
          <CoreRegistriesProvider>{children}</CoreRegistriesProvider>
        </ViewportProvider>
      </SafeAreaProvider>
    </I18nextProvider>
  );
}

function mountSheet(node: ReactNode) {
  if (!root) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() => {
    root?.render(
      <SheetProviders>
        <KeyboardRoot>
          <PortalProvider>
            <BottomSheetModalProvider>
              {node}
              <PortalHost name="modal" />
            </BottomSheetModalProvider>
          </PortalProvider>
        </KeyboardRoot>
      </SheetProviders>,
    );
  });
}

describe("AdaptiveModalSheet wide scrollable={false} height contract", () => {
  it("applies explicit desktopHeight and flex: 1 static body so flex children stay bounded on native Yoga", async () => {
    await page.viewport(1024, 768);
    mountSheet(
      <AdaptiveModalSheet
        visible
        onClose={noop}
        header={BOUNDED_HEADER}
        scrollable={false}
        desktopHeight="80%"
        testID="bounded-sheet"
      >
        <View style={FLEX_CHILD_STYLE} testID="flex-child">
          <Text>Body</Text>
        </View>
      </AdaptiveModalSheet>,
    );

    const dialog = document.querySelector('[data-testid="bounded-sheet"] [role="dialog"]');
    expect(dialog).toBeInstanceOf(HTMLElement);
    expect((dialog as HTMLElement).style.height).toBe("80%");

    const flexChild = document.querySelector('[data-testid="flex-child"]');
    expect(flexChild).toBeInstanceOf(HTMLElement);
    expect((flexChild as HTMLElement).getBoundingClientRect().height).toBeGreaterThan(400);
    // Parent SheetContent wrapper must flex-grow when desktopHeight is fixed.
    const sheetContent = (flexChild as HTMLElement).parentElement!;
    expect(getComputedStyle(sheetContent).flexGrow).toBe("1");
  });

  it("keeps desktopHeight='auto' content-sized without forcing a fixed card height", async () => {
    await page.viewport(1024, 768);
    mountSheet(
      <AdaptiveModalSheet
        visible
        onClose={noop}
        header={AUTO_HEADER}
        scrollable={false}
        desktopHeight="auto"
        testID="auto-sheet"
      >
        <View style={INTRINSIC_CHILD_STYLE} testID="intrinsic-child">
          <Text>Short status</Text>
        </View>
      </AdaptiveModalSheet>,
    );

    const dialog = document.querySelector('[data-testid="auto-sheet"] [role="dialog"]');
    expect(dialog).toBeInstanceOf(HTMLElement);
    expect((dialog as HTMLElement).style.height).toBe("");
    // Card stays compact around the 60pt child rather than stretching to 80% of 768px.
    expect((dialog as HTMLElement).getBoundingClientRect().height).toBeLessThan(260);
  });
});

describe("AdaptiveModalSheet wide dialog fade", () => {
  const FADE_MS = 160;

  function dialogSheet(visible: boolean, onDismiss: () => void, testID = "fading-sheet") {
    return (
      <AdaptiveModalSheet
        visible={visible}
        onClose={noop}
        onDismiss={onDismiss}
        header={BOUNDED_HEADER}
        testID={testID}
      >
        <Text>Body</Text>
      </AdaptiveModalSheet>
    );
  }

  const overlay = (testID = "fading-sheet") =>
    document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
  const dim = (testID = "fading-sheet") =>
    document.querySelector<HTMLElement>(`[data-testid="${testID}-backdrop"]`);
  const layer = (testID = "fading-sheet") => overlay(testID)?.lastElementChild as HTMLElement;
  const card = (testID = "fading-sheet") =>
    overlay(testID)?.querySelector<HTMLElement>('[role="dialog"]');

  const fades = () => [...dim()!.getAnimations(), ...layer().getAnimations()];

  /** Waits out the enter fade, as a dialog that has been open for a moment has long since done. */
  async function settle() {
    await Promise.all(fades().map((animation) => animation.finished));
    // Lets the browser compute the open dialog's style, so the next change starts a transition.
    void overlay()!.offsetHeight;
  }

  /** The opacity values the element's running animations move through, in order. */
  function opacityRamps(element: HTMLElement): string[][] {
    return element.getAnimations().map((animation) => {
      const effect = animation.effect as KeyframeEffect;
      return effect.getKeyframes().map((frame) => String(frame.opacity));
    });
  }

  it("fades the backdrop in with the card", async () => {
    await page.viewport(1024, 768);
    mountSheet(dialogSheet(true, noop));

    expect(opacityRamps(dim()!)).toContainEqual(["0", "1"]);
    expect(opacityRamps(layer())).toContainEqual(["0", "1"]);
    // The card rides the layer's fade. Its own fade would multiply with it and lag behind.
    expect(card()!.getAnimations()).toHaveLength(0);
  });

  it("fades the backdrop and the card out before it dismisses", async () => {
    await page.viewport(1024, 768);
    const onDismiss = vi.fn();
    mountSheet(dialogSheet(true, onDismiss));
    await settle();

    mountSheet(dialogSheet(false, onDismiss));

    expect(overlay()).not.toBeNull();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(opacityRamps(dim()!)).toContainEqual(["1", "0"]);
    expect(opacityRamps(layer())).toContainEqual(["1", "0"]);

    await vi.waitFor(() => expect(overlay()).toBeNull(), { timeout: FADE_MS * 5 });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("keeps the dialog when it reopens mid-fade, and fades out again on the next close", async () => {
    await page.viewport(1024, 768);
    const onDismiss = vi.fn();
    mountSheet(dialogSheet(true, onDismiss));
    await settle();

    mountSheet(dialogSheet(false, onDismiss));
    // Hold the fade halfway, so the reopen lands in the middle of it, not before or after.
    const fading = fades();
    expect(fading).not.toHaveLength(0);
    for (const animation of fading) {
      animation.pause();
      animation.currentTime = FADE_MS / 2;
    }
    mountSheet(dialogSheet(true, onDismiss));
    await Promise.all(fades().map((animation) => animation.finished));

    expect(overlay()).not.toBeNull();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(getComputedStyle(layer()).opacity).toBe("1");
    expect(getComputedStyle(dim()!).opacity).toBe("1");

    mountSheet(dialogSheet(false, onDismiss));
    await vi.waitFor(() => expect(overlay()).toBeNull(), { timeout: FADE_MS * 5 });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("keeps one dim up when a second dialog opens over the first, and fades only the card", async () => {
    await page.viewport(1024, 768);
    mountSheet(
      <>
        {dialogSheet(true, noop, "first")}
        {dialogSheet(false, noop, "second")}
      </>,
    );
    await Promise.all(
      [...dim("first")!.getAnimations(), ...layer("first").getAnimations()].map(
        (animation) => animation.finished,
      ),
    );
    void overlay("first")!.offsetHeight;
    expect(getComputedStyle(dim("first")!).opacity).toBe("1");

    mountSheet(
      <>
        {dialogSheet(true, noop, "first")}
        {dialogSheet(true, noop, "second")}
      </>,
    );

    // The old dim leaves and the new one lands in the same step, with no ramp on either: a ramp
    // on one would show the screen lighter or darker than a single dim for a moment.
    expect(getComputedStyle(dim("first")!).opacity).toBe("0");
    expect(getComputedStyle(dim("second")!).opacity).toBe("1");
    expect(dim("first")!.getAnimations()).toHaveLength(0);
    expect(dim("second")!.getAnimations()).toHaveLength(0);
    expect(opacityRamps(layer("second"))).toContainEqual(["0", "1"]);
  });
});
