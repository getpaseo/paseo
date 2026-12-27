/**
 * @vitest-environment jsdom
 */
import React, { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { PortalProbe, sheetRecorder } from "@/test/recording-bottom-sheet";

vi.mock("@gorhom/portal", async () => (await import("@/test/recording-bottom-sheet")).portalModule);
vi.mock(
  "@gorhom/bottom-sheet",
  async () => (await import("@/test/recording-bottom-sheet")).bottomSheetModule,
);

const viewport = vi.hoisted(() => ({ compact: true }));

vi.mock("@/constants/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...actual,
    useIsCompactFormFactor: () => viewport.compact,
  };
});

import { Combobox } from "./combobox";

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};
const OPTIONS = [{ id: "main", label: "main branch" }];
const NOOP = () => {};

describe("Combobox lazy sheet mounting", () => {
  let container: HTMLDivElement;
  let root: Root;
  let setOpen: (open: boolean) => void;
  let setActive: (active: boolean) => void;
  const onOpenChange = vi.fn<(open: boolean) => void>();

  function Harness() {
    const anchorRef = useRef<View | null>(null);
    const [active, updateActive] = useState(true);
    const [open, updateOpen] = useState(false);
    setActive = updateActive;
    setOpen = updateOpen;
    const handleOpenChange = React.useCallback((next: boolean) => {
      onOpenChange(next);
      updateOpen(next);
    }, []);
    return (
      <I18nextProvider i18n={i18n}>
        <SafeAreaProvider initialMetrics={SAFE_AREA}>
          <CoreRegistriesProvider>
            <RetainedPanelActivity active={active}>
              <View ref={anchorRef} />
              <Combobox
                options={OPTIONS}
                value="main"
                onSelect={NOOP}
                title="Branch"
                open={open}
                onOpenChange={handleOpenChange}
                anchorRef={anchorRef}
              />
            </RetainedPanelActivity>
            <PortalProbe />
          </CoreRegistriesProvider>
        </SafeAreaProvider>
      </I18nextProvider>
    );
  }

  function portalText(): string {
    return container.querySelector("[data-portal-probe]")?.textContent ?? "";
  }

  beforeEach(() => {
    vi.stubGlobal("React", React);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    sheetRecorder.reset();
    onOpenChange.mockClear();
    viewport.compact = true;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("keeps no sheet in the tree while it has never been opened", () => {
    act(() => root.render(<Harness />));

    expect(portalText()).toBe("");
    expect(sheetRecorder.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });
  });

  it("presents on open and leaves the tree only once the dismissal completes", () => {
    act(() => root.render(<Harness />));

    act(() => setOpen(true));
    expect(sheetRecorder.stats).toEqual({ mounts: 1, unmounts: 0, events: ["present"] });
    expect(portalText()).toContain("main branch");
    act(() => sheetRecorder.emitChange(0));

    // Closing keeps the sheet for its exit animation.
    act(() => setOpen(false));
    expect(sheetRecorder.stats).toEqual({
      mounts: 1,
      unmounts: 0,
      events: ["present", "dismiss"],
    });

    act(() => sheetRecorder.emitDismiss());
    expect(sheetRecorder.stats).toEqual({
      mounts: 1,
      unmounts: 1,
      events: ["present", "dismiss"],
    });
    expect(portalText()).toBe("");

    act(() => setOpen(true));
    expect(sheetRecorder.stats).toEqual({
      mounts: 2,
      unmounts: 1,
      events: ["present", "dismiss", "present"],
    });
    expect(portalText()).toContain("main branch");
  });

  it("reports a swipe or backdrop dismissal and leaves the tree", () => {
    act(() => root.render(<Harness />));
    act(() => setOpen(true));
    expect(portalText()).toContain("main branch");
    act(() => sheetRecorder.emitChange(0));

    act(() => sheetRecorder.emitDismiss());

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(sheetRecorder.stats).toEqual({ mounts: 1, unmounts: 1, events: ["present"] });
    expect(portalText()).toBe("");

    act(() => setOpen(true));
    expect(sheetRecorder.stats.events).toEqual(["present", "present"]);
    expect(portalText()).toContain("main branch");
  });

  it("drops the sheet when its panel leaves the screen and stays closed on return", () => {
    act(() => root.render(<Harness />));
    act(() => setOpen(true));
    expect(portalText()).toContain("main branch");
    act(() => sheetRecorder.emitChange(0));

    act(() => setActive(false));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(sheetRecorder.stats).toEqual({ mounts: 1, unmounts: 1, events: ["present"] });
    expect(portalText()).toBe("");

    act(() => setActive(true));
    expect(sheetRecorder.stats.mounts).toBe(1);
    expect(sheetRecorder.stats.unmounts).toBe(1);
    expect(portalText()).toBe("");
  });

  it("keeps no popover or sheet in the tree while closed on a wide layout", () => {
    viewport.compact = false;

    act(() => root.render(<Harness />));

    expect(sheetRecorder.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });
    expect(document.querySelector('[data-testid="combobox-desktop-container"]')).toBeNull();

    // Open proves the container probe fires on wide layout, then close removes it again.
    act(() => setOpen(true));
    expect(document.querySelector('[data-testid="combobox-desktop-container"]')).not.toBeNull();
    expect(sheetRecorder.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });

    act(() => setOpen(false));
    expect(document.querySelector('[data-testid="combobox-desktop-container"]')).toBeNull();
  });
});
