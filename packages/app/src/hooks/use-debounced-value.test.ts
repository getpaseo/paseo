// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useDebouncedValue } from "./use-debounced-value";

it("applies zero-delay clearing immediately and cancels the prior search", () => {
  vi.useFakeTimers();
  try {
    const { result, rerender } = renderHook(
      ({ value, delayMs }) => useDebouncedValue(value, delayMs),
      { initialProps: { value: "old", delayMs: 200 } },
    );
    rerender({ value: "pending", delayMs: 200 });
    act(() => vi.advanceTimersByTime(100));
    expect(result.current).toBe("old");

    rerender({ value: "", delayMs: 0 });
    expect(result.current).toBe("");

    rerender({ value: "new", delayMs: 200 });
    act(() => vi.advanceTimersByTime(100));
    expect(result.current).toBe("");
    act(() => vi.advanceTimersByTime(100));
    expect(result.current).toBe("new");
  } finally {
    vi.useRealTimers();
  }
});
