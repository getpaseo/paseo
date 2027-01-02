import { act, useCallback, useMemo, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ComposerInputPresentation } from "./presentation";
import { resolveComposerSurfacePresentation } from "./state";

let root: Root;
let container: HTMLDivElement;

const NOOP = () => {};
const EMPTY_SURFACE = <View />;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function OverlayHarness() {
  const [showOverlay, setShowOverlay] = useState(false);
  const inputWrapperRef = useRef<View>(null);
  const presentation = resolveComposerSurfacePresentation(showOverlay);

  const openOverlay = useCallback(() => setShowOverlay(true), []);
  const closeOverlay = useCallback(() => setShowOverlay(false), []);
  const inputWrapperStyle = useMemo(
    () => ({ opacity: presentation.input.opacity }),
    [presentation.input.opacity],
  );
  const toolbar = useMemo(
    () => (
      <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
        <TooltipTrigger
          accessibilityRole="button"
          accessibilityLabel="Start dictation"
          onPress={openOverlay}
        >
          <Text>Mic</Text>
        </TooltipTrigger>
        <TooltipContent>
          <Text>Dictation</Text>
        </TooltipContent>
      </Tooltip>
    ),
    [openOverlay],
  );
  const overlay = useMemo(
    () =>
      showOverlay ? (
        <button type="button" onClick={closeOverlay}>
          Cancel dictation
        </button>
      ) : null,
    [closeOverlay, showOverlay],
  );

  return (
    <div>
      <button type="button">Before composer</button>
      <ComposerInputPresentation
        fullscreen={false}
        controlSizing="pointer"
        surface={EMPTY_SURFACE}
        toolbar={toolbar}
        send={null}
        error={null}
        onExit={NOOP}
        inputWrapperRef={inputWrapperRef}
        inputWrapperStyle={inputWrapperStyle}
        inputPointerEvents={presentation.input.pointerEvents}
        attachmentSlot={null}
        showFullscreenButton={false}
        onEnter={NOOP}
        overlay={overlay}
      />
    </div>
  );
}

it("makes the hidden composer surface inert and drops mic focus while the dictation overlay is shown", async () => {
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <OverlayHarness />
      </CoreRegistriesProvider>,
    ),
  );

  const beforeButton = page.getByRole("button", { name: "Before composer" });
  const micButton = page.getByRole("button", { name: "Start dictation" });
  const micElement = micButton.element();
  const tooltip = page.getByRole("tooltip");

  // Activate dictation via keyboard so the mic trigger has :focus-visible when pressed.
  await beforeButton.click();
  await userEvent.keyboard("{Tab}");
  await expect.element(micButton).toHaveFocus();
  await expect.element(tooltip).toBeVisible();

  await userEvent.keyboard("{Enter}");
  const cancelButton = page.getByRole("button", { name: "Cancel dictation" });
  await expect.element(cancelButton).toBeVisible();

  // The hidden composer surface is inert, so the mic trigger drops focus and cannot be reached
  // via Tab or re-open its tooltip while the recording bar is visible.
  expect(document.activeElement).not.toBe(micElement);
  expect(micElement.closest("[inert]")).not.toBeNull();
  await expect.element(tooltip).not.toBeInTheDocument();

  await userEvent.keyboard("{Tab}");
  expect(document.activeElement).not.toBe(micElement);
  await expect.element(tooltip).not.toBeInTheDocument();

  // Ending dictation clears inert and restores interactivity to the composer surface.
  await cancelButton.click();
  await expect.element(cancelButton).not.toBeInTheDocument();
  expect(micElement.closest("[inert]")).toBeNull();
  await micButton.hover();
  await expect.element(tooltip).toBeVisible();
});

it("does not show the mic tooltip over the recording bar after clicking mic and switching apps", async () => {
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <OverlayHarness />
      </CoreRegistriesProvider>,
    ),
  );

  const beforeButton = page.getByRole("button", { name: "Before composer" });
  const micButton = page.getByRole("button", { name: "Start dictation" });
  const micElement = micButton.element();
  const tooltip = page.getByRole("tooltip");

  // Exact Issue #15472 flow: click mic -> move pointer away -> press Shift -> switch apps & back.
  await micButton.click();
  await beforeButton.hover();
  const cancelButton = page.getByRole("button", { name: "Cancel dictation" });
  await expect.element(cancelButton).toBeVisible();
  expect(document.activeElement).not.toBe(micElement);

  await userEvent.keyboard("{Shift}");
  act(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });

  await expect.element(tooltip).not.toBeInTheDocument();
});
