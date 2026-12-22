// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRelativeTimeTick } from "./use-relative-time-tick";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

it("reads the current time when a label starts ticking, not the time it mounted", () => {
  const { result, rerender } = renderHook(({ enabled }) => useRelativeTimeTick({ enabled }), {
    initialProps: { enabled: false },
  });
  expect(result.current).toBe(Date.parse("2026-01-01T00:00:10.000Z"));

  vi.setSystemTime(new Date("2026-01-01T00:00:40.000Z"));
  rerender({ enabled: true });

  expect(result.current).toBe(Date.parse("2026-01-01T00:00:40.000Z"));
});
