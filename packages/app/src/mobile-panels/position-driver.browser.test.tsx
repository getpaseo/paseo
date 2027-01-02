import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Animated } from "react-native";
import { describe, expect, it, vi } from "vitest";
import {
  usePanelMotionStyles,
  usePanelPositionDriver,
  type PanelPositionDriver,
} from "./native-position-driver";
import { PANEL_SLIDE_DURATION_MS, samplePanelPosition } from "./position";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const JS_DRIVER = { useNativeDriver: false } as const;

function readAnimatedNumber(node: unknown): number {
  const value = (node as { __getValue(): number }).__getValue();
  return Object.is(value, -0) ? 0 : value;
}

/**
 * What React Native's Android driver shows `ms` into a timing from 0. `FrameBasedAnimationDriver`
 * holds one value per 60 Hz frame and picks the nearest.
 */
function androidTimingAt(config: Animated.TimingAnimationConfig, ms: number): number {
  const frameMs = 1000 / 60;
  const lastFrame = Math.round(config.duration! / frameMs);
  const frame = Math.min(Math.round(ms / frameMs), lastFrame);
  return config.easing!(frame / lastFrame) * Number(config.toValue);
}

/** The same for an underdamped spring from rest, which `SpringAnimation` solves for any time. */
function androidSpringAt(config: Animated.SpringAnimationConfig, ms: number): number {
  const stiffness = config.stiffness!;
  const damping = config.damping!;
  const mass = config.mass!;
  const toValue = Number(config.toValue);
  const omega0 = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  const omega1 = omega0 * Math.sqrt(1 - zeta * zeta);
  const t = ms / 1000;
  if (config.overshootClamping && t >= (Math.PI - Math.acos(zeta)) / omega1) return toValue;
  const swing = ((zeta * omega0) / omega1) * Math.sin(omega1 * t) + Math.cos(omega1 * t);
  return toValue * (1 - Math.exp(-zeta * omega0 * t) * swing);
}

describe("native panel position driver", () => {
  it("moves an Android slide on every 120 Hz frame, along the shared slide curve", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let driver: PanelPositionDriver | null = null;

    function Harness() {
      driver = usePanelPositionDriver(0, () => {}, { ...JS_DRIVER, os: "android" });
      return null;
    }

    try {
      await act(async () => {
        root.render(<Harness />);
      });
      const timing = vi.spyOn(Animated, "timing");
      const spring = vi.spyOn(Animated, "spring");
      const slide = { seq: 1, from: 0, to: -1, startMs: 0 };
      driver!.apply(slide);
      const positionAt = (ms: number) =>
        spring.mock.calls.length > 0
          ? androidSpringAt(spring.mock.calls[0][1], ms)
          : androidTimingAt(timing.mock.calls[0][1], ms);

      const vsyncs = Array.from({ length: 24 }, (_, frame) => (frame * 1000) / 120);
      const shown = vsyncs.map((ms) => positionAt(ms));
      expect(new Set(shown).size).toBe(vsyncs.length);

      const drift = vsyncs.map((ms, frame) =>
        Math.abs(shown[frame] - samplePanelPosition(slide, ms)),
      );
      expect(Math.max(...drift)).toBeLessThan(0.015);
      expect(positionAt(PANEL_SLIDE_DURATION_MS)).toBe(-1);
    } finally {
      vi.restoreAllMocks();
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("keeps one stable native animated graph across dock/overlay toggles and width changes", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    let driver: PanelPositionDriver | null = null;
    let latestStyles: ReturnType<typeof usePanelMotionStyles> | null = null;

    function Harness({
      isLeft,
      width,
      docked,
    }: {
      isLeft: boolean;
      width: number;
      docked: boolean;
    }) {
      driver = usePanelPositionDriver(0, () => {}, JS_DRIVER);
      latestStyles = usePanelMotionStyles(driver, { isLeft, width, docked }, JS_DRIVER);
      return null;
    }

    try {
      await act(async () => {
        root.render(<Harness isLeft width={269} docked={false} />);
      });

      const initialStyles = latestStyles!;
      const initialPanel = initialStyles.panel;
      const initialTranslateX = initialStyles.panel.transform[0].translateX;
      const initialBackdrop = initialStyles.backdrop;
      const initialBackdropOpacity = initialStyles.backdrop.opacity;

      // Closed overlay at center starts at translateX = 0, backdrop opacity = 0, and has no
      // NativeAnimated overlay opacity node.
      expect(readAnimatedNumber(initialTranslateX)).toBe(0);
      expect(readAnimatedNumber(initialBackdropOpacity)).toBe(0);
      expect(initialStyles.overlay).toBeUndefined();

      // Unfolded portrait reopen: overlay -> dock at same width (269pt).
      await act(async () => {
        root.render(<Harness isLeft width={269} docked />);
      });
      expect(latestStyles).toBe(initialStyles);
      expect(latestStyles!.panel).toBe(initialPanel);
      expect(latestStyles!.panel.transform[0].translateX).toBe(initialTranslateX);
      expect(latestStyles!.backdrop).toBe(initialBackdrop);
      expect(latestStyles!.backdrop.opacity).toBe(initialBackdropOpacity);
      expect(readAnimatedNumber(latestStyles!.panel.transform[0].translateX)).toBe(0);
      expect(readAnimatedNumber(latestStyles!.backdrop.opacity)).toBe(0);

      // Fold: dock (320pt) -> closed overlay (382pt).
      await act(async () => {
        root.render(<Harness isLeft width={320} docked />);
      });
      await act(async () => {
        root.render(<Harness isLeft width={382} docked={false} />);
      });
      expect(latestStyles).toBe(initialStyles);
      expect(latestStyles!.panel).toBe(initialPanel);
      expect(latestStyles!.panel.transform[0].translateX).toBe(initialTranslateX);
      expect(latestStyles!.backdrop).toBe(initialBackdrop);
      expect(latestStyles!.backdrop.opacity).toBe(initialBackdropOpacity);
      expect(readAnimatedNumber(latestStyles!.panel.transform[0].translateX)).toBe(0);

      // Swiping open on the folded overlay translates 0 -> +382 to cancel static `left: -382`.
      driver!.value.setValue(-0.5);
      expect(readAnimatedNumber(latestStyles!.panel.transform[0].translateX)).toBeCloseTo(191, 5);
      expect(readAnimatedNumber(latestStyles!.backdrop.opacity)).toBeCloseTo(0.5, 5);
      driver!.value.setValue(-1);
      expect(readAnimatedNumber(latestStyles!.panel.transform[0].translateX)).toBeCloseTo(382, 5);
      expect(readAnimatedNumber(latestStyles!.backdrop.opacity)).toBeCloseTo(1, 5);

      // Width update while mounted updates the native multiplication factor without recreating nodes.
      await act(async () => {
        root.render(<Harness isLeft width={466} docked={false} />);
      });
      expect(latestStyles!.panel.transform[0].translateX).toBe(initialTranslateX);
      expect(readAnimatedNumber(latestStyles!.panel.transform[0].translateX)).toBeCloseTo(466, 5);

      // Unfold back to docked at center returns to translateX = 0 on the exact same node.
      driver!.value.setValue(0);
      await act(async () => {
        root.render(<Harness isLeft width={320} docked />);
      });
      expect(latestStyles!.panel.transform[0].translateX).toBe(initialTranslateX);
      expect(readAnimatedNumber(latestStyles!.panel.transform[0].translateX)).toBe(0);
      expect(readAnimatedNumber(latestStyles!.backdrop.opacity)).toBe(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("translates right panels from 0 to -width and never moves a docked opposite panel during cross-panel swipes", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    let driver: PanelPositionDriver | null = null;
    let leftStyles: ReturnType<typeof usePanelMotionStyles> | null = null;
    let rightStyles: ReturnType<typeof usePanelMotionStyles> | null = null;

    function Harness({
      leftDocked,
      rightDocked,
      leftWidth,
      rightWidth,
    }: {
      leftDocked: boolean;
      rightDocked: boolean;
      leftWidth: number;
      rightWidth: number;
    }) {
      driver = usePanelPositionDriver(0, () => {}, JS_DRIVER);
      leftStyles = usePanelMotionStyles(
        driver,
        { isLeft: true, width: leftWidth, docked: leftDocked },
        JS_DRIVER,
      );
      rightStyles = usePanelMotionStyles(
        driver,
        { isLeft: false, width: rightWidth, docked: rightDocked },
        JS_DRIVER,
      );
      return null;
    }

    try {
      // Left docked, right overlay swipes open (0 -> +1): left stays at translateX = 0.
      await act(async () => {
        root.render(<Harness leftDocked rightDocked={false} leftWidth={320} rightWidth={382} />);
      });

      for (const pos of [0, 0.25, 0.5, 1]) {
        driver!.value.setValue(pos);
        expect(readAnimatedNumber(leftStyles!.panel.transform[0].translateX)).toBe(0);
        expect(readAnimatedNumber(leftStyles!.backdrop.opacity)).toBe(0);
        expect(readAnimatedNumber(rightStyles!.panel.transform[0].translateX)).toBeCloseTo(
          -pos * 382,
          5,
        );
        expect(readAnimatedNumber(rightStyles!.backdrop.opacity)).toBeCloseTo(pos, 5);
      }

      // Symmetrically: right docked, left overlay swipes open (0 -> -1): right stays at translateX = 0.
      driver!.value.setValue(0);
      await act(async () => {
        root.render(<Harness leftDocked={false} rightDocked leftWidth={280} rightWidth={320} />);
      });

      for (const pos of [0, -0.25, -0.5, -1]) {
        driver!.value.setValue(pos);
        expect(readAnimatedNumber(rightStyles!.panel.transform[0].translateX)).toBe(0);
        expect(readAnimatedNumber(rightStyles!.backdrop.opacity)).toBe(0);
        expect(readAnimatedNumber(leftStyles!.panel.transform[0].translateX)).toBeCloseTo(
          -pos * 280,
          5,
        );
        expect(readAnimatedNumber(leftStyles!.backdrop.opacity)).toBeCloseTo(-pos, 5);
      }
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("skips redundant Animated.Value.setValue calls when already held at the requested position", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let driver: PanelPositionDriver | null = null;

    function Harness() {
      driver = usePanelPositionDriver(0, () => {}, JS_DRIVER);
      return null;
    }

    try {
      await act(async () => {
        root.render(<Harness />);
      });

      const setValueSpy = vi.spyOn(driver!.value, "setValue");

      // Already held at initialPosition (0): redundant snap must not flush to NativeAnimated.
      driver!.apply({ seq: 1, from: 0, to: 0, startMs: 0 });
      expect(setValueSpy).not.toHaveBeenCalled();

      // Moving to a new held position does call setValue, and repeating it is skipped.
      driver!.apply({ seq: 2, from: -0.4, to: -0.4, startMs: 0 });
      driver!.apply({ seq: 3, from: -0.4, to: -0.4, startMs: 0 });
      expect(setValueSpy).toHaveBeenCalledTimes(1);
      expect(setValueSpy).toHaveBeenCalledWith(-0.4);

      // Snapping back to 0 while a slide is in flight MUST call setValue(0) to stop the slide.
      driver!.apply({ seq: 4, from: -0.4, to: -1, startMs: 0 });
      setValueSpy.mockClear();
      driver!.apply({ seq: 5, from: 0, to: 0, startMs: 0 });
      expect(setValueSpy).toHaveBeenCalledTimes(1);
      expect(setValueSpy).toHaveBeenCalledWith(0);

      // Repeating 0 after the snap is skipped again.
      driver!.apply({ seq: 6, from: 0, to: 0, startMs: 0 });
      expect(setValueSpy).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
