import React, { act, useCallback, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { Pressable, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MenuOverlay } from "@/components/ui/menu/menu-overlay";
import { getOverlayRoot, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { Overlay } from "./overlay";

beforeEach(() => vi.stubGlobal("React", React));
let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.replaceChildren();
  root = null;
  container = null;
});

function mount(node: ReactNode): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(node));
}

async function frames(count = 2): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
  }
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = (id: string) => act(() => byTestId(id)?.click());
const pressEscape = () =>
  act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

function GlobalDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const layer = useGlobalOverlayLayer("modal", open);
  const onKeyDown = useCallback(
    (e: KeyboardInputEvent) => (e.key === "Escape" ? (onClose(), true) : false),
    [onClose],
  );
  const scope = useOverlayRegistration({ keys: ["Escape"], active: open, layer, onKeyDown });
  const style = useMemo(() => ({ zIndex: layer }), [layer]);
  return open
    ? createPortal(
        <div ref={scope.ref} style={style}>
          <input data-testid="palette-input" autoFocus />
        </div>,
        getOverlayRoot(),
      )
    : null;
}

function Harness({ onClosed }: { onClosed: () => void }) {
  const [open, setOpen] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [menu, setMenu] = useState(false);
  const [palette, setPalette] = useState(false);
  const close = useCallback(() => {
    setOpen(false);
    onClosed();
  }, [onClosed]);
  const openConfirm = useCallback(() => setConfirming(true), []);
  const closeConfirm = useCallback(() => setConfirming(false), []);
  const openMenu = useCallback(() => setMenu(true), []);
  const closeMenu = useCallback(() => setMenu(false), []);
  const openPalette = useCallback(() => setPalette(true), []);
  const closePalette = useCallback(() => setPalette(false), []);
  return (
    <>
      <Overlay open={open} onClose={close} accessibilityLabel="New todo">
        <View testID="box">
          <Pressable testID="open-confirm" onPress={openConfirm}>
            <Text>Confirm</Text>
          </Pressable>
          <Pressable testID="menu-trigger" onPress={openMenu}>
            <Text>Project</Text>
          </Pressable>
          <MenuOverlay visible={menu} onClose={closeMenu}>
            <View testID="menu">
              <Text>Paseo</Text>
            </View>
          </MenuOverlay>
        </View>
        <Overlay open={confirming} onClose={closeConfirm} backdrop="clear">
          <View testID="confirm">
            <Text>Discard?</Text>
          </View>
        </Overlay>
      </Overlay>
      <button data-testid="open-palette" type="button" onClick={openPalette} />
      <GlobalDialog open={palette} onClose={closePalette} />
    </>
  );
}

describe("plugin Overlay on the web", () => {
  it("portals into overlay root, stacks Escape across nested overlay/menu/global dialog, and dismisses on backdrop", async () => {
    const onClosed = vi.fn();
    mount(<Harness onClosed={onClosed} />);
    await frames();

    const box = byTestId("box");
    expect(getOverlayRoot().contains(box)).toBe(true);
    expect(box?.closest('[role="dialog"]')?.getAttribute("aria-label")).toBe("New todo");
    expect(box?.closest('[role="dialog"]')?.contains(document.activeElement)).toBe(true);

    // Nested overlay closes first on Escape
    click("open-confirm");
    await frames();
    expect(byTestId("confirm")).not.toBeNull();
    pressEscape();
    expect(byTestId("confirm")).toBeNull();
    expect(byTestId("box")).not.toBeNull();

    // Host menu closes first on Escape
    click("menu-trigger");
    await frames();
    expect(byTestId("menu")).not.toBeNull();
    pressEscape();
    await frames();
    expect(byTestId("menu")).toBeNull();

    // Global dialog takes focus cleanly without focus fight and closes first on Escape
    click("open-palette");
    await frames(4);
    expect(document.activeElement).toBe(byTestId("palette-input"));
    await frames(4);
    expect(document.activeElement).toBe(byTestId("palette-input"));
    pressEscape();
    await frames();
    expect(byTestId("palette-input")).toBeNull();
    expect(onClosed).not.toHaveBeenCalled();

    // Backdrop dismiss closes outer overlay
    click("plugin-overlay-backdrop");
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(byTestId("box")).toBeNull();
  });
});
