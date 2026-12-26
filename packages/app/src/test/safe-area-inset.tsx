import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { SafeAreaInsetsContext, type EdgeInsets } from "react-native-safe-area-context";
import { expect } from "vitest";
import { SheetBottomInset } from "@/components/adaptive-modal-sheet";

const FRAME_WIDTH = 390;
const FRAME_HEIGHT = 600;
const SHEET_FILL_STYLE = { flex: 1, minHeight: 0 } as const;
const ZERO_INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };

interface SafeAreaProbeOptions {
  renderSubject: () => ReactNode;
  barTestID: string;
  descendantTestID: string;
}

function queryRequired(host: HTMLElement, testID: string): HTMLElement {
  const element = host.querySelector(`[data-testid="${testID}"]`);
  if (!(element instanceof HTMLElement)) {
    throw new Error(`Missing element ${testID}`);
  }
  return element;
}

/**
 * Mounts `renderSubject` inside an explicit safe-area boundary, measures bottom bar clearance
 * relative to the host container, reads the descendant inset probe, and unmounts on exit.
 */
function measureSafeArea({
  renderSubject,
  insets,
  insideSheet = false,
  barTestID,
  descendantTestID,
}: SafeAreaProbeOptions & { insets: EdgeInsets; insideSheet?: boolean }): {
  clearance: number;
  descendantInsets: string;
} {
  const host = document.createElement("div");
  host.style.width = `${FRAME_WIDTH}px`;
  host.style.height = `${FRAME_HEIGHT}px`;
  host.style.display = "flex";
  host.style.flexDirection = "column";
  document.body.appendChild(host);
  const root = createRoot(host);
  const subject = renderSubject();
  const body = insideSheet ? (
    <SheetBottomInset style={SHEET_FILL_STYLE} testID="sheet-body">
      {subject}
    </SheetBottomInset>
  ) : (
    subject
  );
  try {
    act(() =>
      root.render(
        <SafeAreaInsetsContext.Provider value={insets}>{body}</SafeAreaInsetsContext.Provider>,
      ),
    );
    const clearance =
      host.getBoundingClientRect().bottom -
      queryRequired(host, barTestID).getBoundingClientRect().bottom;
    const descendantInsets = queryRequired(host, descendantTestID).textContent ?? "";
    return { clearance, descendantInsets };
  } finally {
    act(() => root.unmount());
    host.remove();
  }
}

export function expectClearsBottomInset(
  options: SafeAreaProbeOptions & { insets: EdgeInsets; expectedDescendantInsets: string },
): void {
  const baseline = measureSafeArea({
    ...options,
    insets: { ...options.insets, bottom: 0 },
  });
  const padded = measureSafeArea({ ...options, insets: options.insets });
  expect(padded.clearance - baseline.clearance).toBeCloseTo(options.insets.bottom, 0);
  expect(padded.descendantInsets).toBe(options.expectedDescendantInsets);
}

export function expectConsumesBottomInsetOnce(
  options: SafeAreaProbeOptions & { insets: EdgeInsets; expectedDescendantInsets: string },
): void {
  const single = measureSafeArea({ ...options, insets: options.insets });
  const nested = measureSafeArea({ ...options, insets: options.insets, insideSheet: true });
  expect(nested.clearance).toBeCloseTo(single.clearance, 1);
  expect(nested.descendantInsets).toBe(options.expectedDescendantInsets);
}

export function expectPreservesZeroBottomInset(
  options: SafeAreaProbeOptions & { expectedDescendantInsets: string },
): void {
  const baseline = measureSafeArea({ ...options, insets: ZERO_INSETS });
  expect(baseline.descendantInsets).toBe(options.expectedDescendantInsets);
}
