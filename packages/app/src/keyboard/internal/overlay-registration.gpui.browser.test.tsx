import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { overlays, type KeyboardInputEvent } from "./overlays";
import {
  setHardwareKeyboardOverlayKeys,
  subscribeHardwareKeyboardKeyActivationSuppression,
} from "./sources/hardware.gpui";

const focusEvents: string[] = [];
let nextClaim = 1;

vi.mock("./gpui-desktop-window", () => ({
  useGpuiDesktopWindow: () => ({
    saveFocus(options?: { takeModalRestore?: boolean }) {
      const id = nextClaim++;
      focusEvents.push(`save:${id}:take=${Boolean(options?.takeModalRestore)}`);
      let settled = false;
      return {
        hasTarget: true,
        restore() {
          if (!settled) {
            settled = true;
            focusEvents.push(`restore:${id}`);
          }
          return Promise.resolve(true);
        },
        discard() {
          if (!settled) {
            settled = true;
            focusEvents.push(`discard:${id}`);
          }
        },
      };
    },
  }),
}));

import { useOverlayKeys } from "./overlay-registration.gpui";

const ESCAPE_KEYS = ["Escape"] as const;
const ESCAPE_ENTER_KEYS = ["Escape", "Enter"] as const;

function fakeEvent(key: string): KeyboardInputEvent {
  return {
    key,
    code: key,
    repeat: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault() {},
    stopPropagation() {},
  };
}

function OverlayProbe({
  active,
  layer,
  keys,
  manageFocus = true,
  label,
  log,
}: {
  active: boolean;
  layer: number;
  keys: readonly string[];
  manageFocus?: boolean;
  label?: string;
  log?: string[];
}) {
  useOverlayKeys({
    active,
    layer,
    keys,
    manageFocus,
    onKeyDown: (event) => {
      if (label && log) log.push(`${label}:${event.key}`);
      return true;
    },
  });
  return null;
}

describe("useOverlayKeys (GPUI)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    focusEvents.length = 0;
    nextClaim = 1;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    setHardwareKeyboardOverlayKeys([]);
  });

  it("dispatches to the top overlay and does not restore a covered overlay closed beneath it", () => {
    const received: string[] = [];

    // Open A (layer 10) then B (layer 20) above it.
    act(() => {
      root.render(
        <>
          <OverlayProbe active layer={10} keys={ESCAPE_KEYS} label="A" log={received} />
          <OverlayProbe active layer={20} keys={ESCAPE_KEYS} label="B" log={received} />
        </>,
      );
    });
    expect(focusEvents).toEqual(["save:1:take=true", "save:2:take=true"]);

    expect(overlays.dispatch(fakeEvent("Escape"))).toBe(true);
    expect(received).toEqual(["B:Escape"]);

    // Close covered overlay A while B remains open: A must discard, never restore behind B.
    act(() => {
      root.render(
        <>
          <OverlayProbe active={false} layer={10} keys={ESCAPE_KEYS} label="A" log={received} />
          <OverlayProbe active layer={20} keys={ESCAPE_KEYS} label="B" log={received} />
        </>,
      );
    });
    expect(focusEvents).toEqual(["save:1:take=true", "save:2:take=true", "discard:1"]);
    expect(overlays.dispatch(fakeEvent("Escape"))).toBe(true);
    expect(received).toEqual(["B:Escape", "B:Escape"]);

    // Close top overlay B: B restores focus.
    act(() => {
      root.render(
        <>
          <OverlayProbe active={false} layer={10} keys={ESCAPE_KEYS} label="A" log={received} />
          <OverlayProbe active={false} layer={20} keys={ESCAPE_KEYS} label="B" log={received} />
        </>,
      );
    });
    expect(focusEvents).toEqual(["save:1:take=true", "save:2:take=true", "discard:1", "restore:2"]);
  });

  it("publishes dynamic key changes on an open overlay to key-activation suppression without resetting focus", () => {
    const suppressionStates: Array<{ enter: boolean; space: boolean }> = [];
    const unsubscribeOverlays = overlays.subscribe(() => {
      setHardwareKeyboardOverlayKeys(overlays.getKeys());
    });
    const unsubscribeSuppression = subscribeHardwareKeyboardKeyActivationSuppression((next) => {
      suppressionStates.push(next);
    });

    try {
      // Home page: Escape only.
      act(() => {
        root.render(<OverlayProbe active layer={10} keys={ESCAPE_KEYS} />);
      });
      expect(focusEvents).toEqual(["save:1:take=true"]);
      expect(suppressionStates.at(-1)).toEqual({ enter: false, space: false });

      // Model page: adds Enter while sheet stays mounted.
      act(() => {
        root.render(<OverlayProbe active layer={10} keys={ESCAPE_ENTER_KEYS} />);
      });
      expect(focusEvents).toEqual(["save:1:take=true"]);
      expect(suppressionStates.at(-1)).toEqual({ enter: true, space: false });

      // Back to Home page: drops Enter while sheet stays mounted.
      act(() => {
        root.render(<OverlayProbe active layer={10} keys={ESCAPE_KEYS} />);
      });
      expect(focusEvents).toEqual(["save:1:take=true"]);
      expect(suppressionStates.at(-1)).toEqual({ enter: false, space: false });
    } finally {
      unsubscribeSuppression();
      unsubscribeOverlays();
    }
  });
});
