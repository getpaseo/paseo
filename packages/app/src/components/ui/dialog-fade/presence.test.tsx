/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DIALOG_FADE_MS, useIsDialogPresent } from "./presence";

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function renderPresence(initial: { visible: boolean; enabled?: boolean }) {
  const onFadedOut = vi.fn();
  const view = renderHook(
    ({ visible, enabled }) => useIsDialogPresent({ visible, enabled, onFadedOut }),
    { initialProps: { enabled: true, ...initial } },
  );
  return { ...view, onFadedOut };
}

describe("useIsDialogPresent", () => {
  it("is present as soon as the dialog opens", () => {
    const { result, rerender } = renderPresence({ visible: false });
    expect(result.current).toBe(false);

    rerender({ visible: true, enabled: true });

    expect(result.current).toBe(true);
  });

  it("keeps the dialog mounted while it fades out, then reports it gone once", () => {
    const { result, rerender, onFadedOut } = renderPresence({ visible: true });

    rerender({ visible: false, enabled: true });
    expect(result.current).toBe(true);

    act(() => vi.advanceTimersByTime(DIALOG_FADE_MS - 1));
    expect(result.current).toBe(true);
    expect(onFadedOut).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe(false);
    expect(onFadedOut).toHaveBeenCalledTimes(1);
  });

  it("reopening mid-fade keeps the dialog and never reports it gone", () => {
    const { result, rerender, onFadedOut } = renderPresence({ visible: true });

    rerender({ visible: false, enabled: true });
    act(() => vi.advanceTimersByTime(DIALOG_FADE_MS / 2));
    rerender({ visible: true, enabled: true });
    act(() => vi.advanceTimersByTime(DIALOG_FADE_MS * 2));

    expect(result.current).toBe(true);
    expect(onFadedOut).not.toHaveBeenCalled();

    // The next close fades out again from the start.
    rerender({ visible: false, enabled: true });
    act(() => vi.advanceTimersByTime(DIALOG_FADE_MS));
    expect(result.current).toBe(false);
    expect(onFadedOut).toHaveBeenCalledTimes(1);
  });

  it("stays out of the way of a presentation that animates itself", () => {
    const { result, rerender, onFadedOut } = renderPresence({ visible: true, enabled: false });
    expect(result.current).toBe(true);

    rerender({ visible: false, enabled: false });
    act(() => vi.advanceTimersByTime(DIALOG_FADE_MS * 2));

    expect(result.current).toBe(false);
    expect(onFadedOut).not.toHaveBeenCalled();
  });

  it("does not report a dismissal for a dialog that turns into a self-animated presentation while open", () => {
    const { result, rerender, onFadedOut } = renderPresence({ visible: true });

    // The window narrows: the same open dialog is now a compact sheet that animates itself.
    rerender({ visible: true, enabled: false });
    rerender({ visible: false, enabled: false });
    act(() => vi.advanceTimersByTime(DIALOG_FADE_MS * 2));

    expect(result.current).toBe(false);
    expect(onFadedOut).not.toHaveBeenCalled();
  });

  it("finishes at once when the dialog turns into a self-animated presentation mid-fade", () => {
    const { result, rerender, onFadedOut } = renderPresence({ visible: true });

    rerender({ visible: false, enabled: true });
    rerender({ visible: false, enabled: false });

    expect(result.current).toBe(false);
    expect(onFadedOut).toHaveBeenCalledTimes(1);
  });
});
