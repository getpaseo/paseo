import React, { act, type ReactNode } from "react";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Text } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import { page, userEvent } from "vitest/browser";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { AdaptiveRenameModal } from "@/components/rename-modal";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { DragProvider } from "@/dnd";
import { i18n } from "@/i18n/i18next";
import { RetainedPanelActivity } from "@/components/retained-panel";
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

const BOUNDED_HEADER: SheetHeader = { title: "Bounded sheet" };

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
          <PortalProvider shouldAddRootHost={false}>
            <DragProvider>
              <BottomSheetModalProvider>
                {node}
                <PortalHost name="modal" />
              </BottomSheetModalProvider>
              <PortalHost name="root" />
            </DragProvider>
          </PortalProvider>
        </KeyboardRoot>
      </SheetProviders>,
    );
  });
}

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
const layer = (testID = "fading-sheet") =>
  document.querySelector<HTMLElement>(`[data-testid="${testID}-layer"]`) as HTMLElement;
const card = (testID = "fading-sheet") =>
  overlay(testID)?.querySelector<HTMLElement>('[role="dialog"]');

const fades = (...ids: string[]) =>
  (ids.length ? ids : ["fading-sheet"])
    .flatMap((id) => [dim(id)!, layer(id)])
    .flatMap((element) => element.getAnimations());

/** Waits out the enter fade, as a dialog that has been open for a moment has long since done. */
async function settle(...ids: string[]) {
  await Promise.all(fades(...ids).map((animation) => animation.finished));
  // Lets the browser compute the open dialog's style, so the next change starts a transition.
  void overlay(ids[0])!.offsetHeight;
}

/** The opacity values the element's running animations move through, in order. */
function opacityRamps(element: HTMLElement): string[][] {
  return element.getAnimations().map((animation) => {
    const effect = animation.effect as KeyframeEffect;
    return effect.getKeyframes().map((frame) => String(frame.opacity));
  });
}

const animatesOpacity = (animation: Animation) =>
  (animation.effect as KeyframeEffect).getKeyframes().some((frame) => "opacity" in frame);

/** Whether an animation on the element starts from transparent, as an enter fade does. */
const fadesIn = (element: HTMLElement) =>
  opacityRamps(element).some((ramp) => ramp[0] === "0" && ramp.length >= 1);

describe("AdaptiveModalSheet wide dialog fade", () => {
  it("fades the backdrop in with the card", async () => {
    await page.viewport(1024, 768);
    mountSheet(dialogSheet(true, noop));

    expect(fadesIn(dim()!)).toBe(true);
    expect(fadesIn(layer())).toBe(true);
    // The card rides the layer's fade. An opacity fade of its own would multiply with it and lag.
    const cardOpacityFades = card()!.getAnimations().filter(animatesOpacity);
    expect(cardOpacityFades).toHaveLength(0);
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

  it("stacks a second dim over the first when a dialog opens over one that stays open", async () => {
    await page.viewport(1024, 768);
    mountSheet(
      <>
        {dialogSheet(true, noop, "first")}
        {dialogSheet(false, noop, "second")}
      </>,
    );
    await settle("first");

    mountSheet(
      <>
        {dialogSheet(true, noop, "first")}
        {dialogSheet(true, noop, "second")}
      </>,
    );

    expect(fadesIn(dim("second")!)).toBe(true);
    await settle("first", "second");
    expect(getComputedStyle(dim("first")!).opacity).toBe("1");
    expect(getComputedStyle(dim("second")!).opacity).toBe("1");
  });
});

describe("AdaptiveModalSheet one wide dialog replacing another", () => {
  async function openFirstThenReplaceItWithSecond(
    onDismissFirst: () => void,
    onDismissSecond: () => void,
  ) {
    await page.viewport(1024, 768);
    mountSheet(
      <>
        {dialogSheet(true, onDismissFirst, "first")}
        {dialogSheet(false, onDismissSecond, "second")}
      </>,
    );
    await settle("first");
    mountSheet(
      <>
        {dialogSheet(false, onDismissFirst, "first")}
        {dialogSheet(true, onDismissSecond, "second")}
      </>,
    );
  }

  it("keeps the first dialog's dim up and adds none, so the screen never lightens between", async () => {
    await openFirstThenReplaceItWithSecond(noop, noop);

    expect(getComputedStyle(dim("first")!).opacity).toBe("1");
    expect(getComputedStyle(dim("second")!).opacity).toBe("0");
    // The replaced dialog's card fades out and stays out while the dim stays up under the new one.
    await vi.waitFor(() => expect(getComputedStyle(layer("first")).display).toBe("none"), {
      timeout: FADE_MS * 5,
    });
    expect(overlay("first")).not.toBeNull();
    expect(getComputedStyle(dim("first")!).opacity).toBe("1");
  });

  it("reports the first dialog dismissed when its fade ends, not when its hold does", async () => {
    const onDismissFirst = vi.fn();
    await openFirstThenReplaceItWithSecond(onDismissFirst, noop);

    await vi.waitFor(() => expect(onDismissFirst).toHaveBeenCalledTimes(1), {
      timeout: FADE_MS * 5,
    });
    expect(overlay("first")).not.toBeNull();
  });

  it("takes no input while it only holds the dim", async () => {
    await openFirstThenReplaceItWithSecond(noop, noop);
    await vi.waitFor(() => expect(getComputedStyle(layer("first")).display).toBe("none"), {
      timeout: FADE_MS * 5,
    });

    expect(getComputedStyle(overlay("first")!).pointerEvents).toBe("none");
    expect(card("first")).not.toBeNull();
  });

  it("fades the dim out once, and lets the first dialog go, when the second one closes", async () => {
    const onDismissFirst = vi.fn();
    const onDismissSecond = vi.fn();
    await openFirstThenReplaceItWithSecond(onDismissFirst, onDismissSecond);
    await settle("second");
    await vi.waitFor(() => expect(onDismissFirst).toHaveBeenCalledTimes(1), {
      timeout: FADE_MS * 5,
    });
    void overlay("first")!.offsetHeight;

    mountSheet(
      <>
        {dialogSheet(false, onDismissFirst, "first")}
        {dialogSheet(false, onDismissSecond, "second")}
      </>,
    );

    // The dim only ever goes down from here: it does not fade in again on the way out.
    expect(fadesIn(dim("first")!)).toBe(false);
    expect(opacityRamps(dim("first")!)).toContainEqual(["1", "0"]);
    await vi.waitFor(
      () => {
        expect(overlay("second")).toBeNull();
        expect(overlay("first")).toBeNull();
      },
      { timeout: FADE_MS * 5 },
    );
    expect(onDismissFirst).toHaveBeenCalledTimes(1);
    expect(onDismissSecond).toHaveBeenCalledTimes(1);
  });

  it("lets the held dialog go with the stack when the host unmounts mid-hold", async () => {
    await openFirstThenReplaceItWithSecond(noop, noop);
    await vi.waitFor(() => expect(getComputedStyle(layer("first")).display).toBe("none"), {
      timeout: FADE_MS * 5,
    });

    act(() => root?.unmount());
    root = null;

    expect(overlay("first")).toBeNull();
    expect(overlay("second")).toBeNull();
  });
});

describe("AdaptiveModalSheet in a retained panel that goes inactive", () => {
  it("leaves the dim to a dialog opened elsewhere while the hidden one was fading out", async () => {
    await page.viewport(1024, 768);
    const panel = (active: boolean, visible: boolean) => (
      <RetainedPanelActivity active={active}>
        <AdaptiveModalSheet
          visible={visible}
          onClose={noop}
          header={BOUNDED_HEADER}
          testID="in-panel"
        >
          <Text>Body</Text>
        </AdaptiveModalSheet>
      </RetainedPanelActivity>
    );
    const outside = (visible: boolean) => (
      <AdaptiveModalSheet visible={visible} onClose={noop} header={BOUNDED_HEADER} testID="outside">
        <Text>Body</Text>
      </AdaptiveModalSheet>
    );
    mountSheet(
      <>
        {panel(true, true)}
        {outside(false)}
      </>,
    );
    await settle("in-panel");

    // Its dialog starts to fade out, the panel goes inactive and another dialog opens, all before
    // the fade would have ended.
    mountSheet(
      <>
        {panel(true, false)}
        {outside(false)}
      </>,
    );
    mountSheet(
      <>
        {panel(false, false)}
        {outside(true)}
      </>,
    );
    await vi.waitFor(() => expect(overlay("in-panel")).toBeNull(), { timeout: FADE_MS * 5 });
    await settle("outside");

    expect(getComputedStyle(dim("outside")!).opacity).toBe("1");
  });
});

function renameDialog(visible: boolean, onClose: () => void = noop) {
  return (
    <>
      {/* Stands in for the screen beneath: the control that opened the dialog, and a composer. */}
      <button type="button">Behind the dialog</button>
      <AdaptiveRenameModal
        visible={visible}
        title="Rename workspace"
        initialValue="main"
        onClose={onClose}
        onSubmit={noop}
        testID="rename"
      />
    </>
  );
}

const renameField = () => document.querySelector<HTMLInputElement>('[data-testid="rename-input"]');
const behindTheDialog = () =>
  [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "Behind the dialog",
  )!;

describe("AdaptiveModalSheet focus in a dialog with a field", () => {
  it("opens in the field with its name selected, without focusing anything else first", async () => {
    await page.viewport(1024, 768);
    const focused: EventTarget[] = [];
    const record = (event: FocusEvent) => focused.push(event.target!);
    document.addEventListener("focusin", record, true);
    onTestFinished(() => document.removeEventListener("focusin", record, true));

    mountSheet(renameDialog(true));

    await vi.waitFor(() => expect(document.activeElement).toBe(renameField()));
    await userEvent.keyboard("trunk");
    expect(renameField()!.value).toBe("trunk");
    expect(focused).toEqual([renameField()]);
  });

  it("gives focus and the caret back to the field when the screen beneath takes them", async () => {
    await page.viewport(1024, 768);
    mountSheet(renameDialog(true));
    await vi.waitFor(() => expect(document.activeElement).toBe(renameField()));
    await userEvent.keyboard("tru");

    // What a composer does when its autofocus runs late, behind an open dialog.
    act(() => behindTheDialog().focus());

    await vi.waitFor(() => expect(document.activeElement).toBe(renameField()));
    await userEvent.keyboard("nk");
    expect(renameField()!.value).toBe("trunk");
  });

  it("moves on to a control with Shift+Tab after a click on the dialog's own text", async () => {
    await page.viewport(1024, 768);
    mountSheet(renameDialog(true));
    await vi.waitFor(() => expect(document.activeElement).toBe(renameField()));
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await userEvent.click(page.getByText("Rename workspace"));
    expect(document.activeElement).toBe(dialog);

    await userEvent.tab({ shift: true });

    await vi.waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(dialog);
    });
  });

  it("opens in the field again when reopened before it has faded out", async () => {
    await page.viewport(1024, 768);
    mountSheet(renameDialog(false));
    act(() => behindTheDialog().focus());
    mountSheet(renameDialog(true));
    await vi.waitFor(() => expect(document.activeElement).toBe(renameField()));
    const field = renameField();

    mountSheet(renameDialog(false));
    expect(document.activeElement).toBe(behindTheDialog());
    mountSheet(renameDialog(true));

    expect(renameField()).toBe(field);
    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    await userEvent.keyboard("trunk");
    expect(field!.value).toBe("trunk");
  });

  it("closes on Escape and returns focus to where it was opened from", async () => {
    await page.viewport(1024, 768);
    const onClose = vi.fn(() => mountSheet(renameDialog(false, onClose)));
    mountSheet(renameDialog(false, onClose));
    act(() => behindTheDialog().focus());
    mountSheet(renameDialog(true, onClose));
    await vi.waitFor(() => expect(document.activeElement).toBe(renameField()));

    await userEvent.keyboard("{Escape}");

    expect(onClose).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(document.activeElement).toBe(behindTheDialog()));
  });
});
