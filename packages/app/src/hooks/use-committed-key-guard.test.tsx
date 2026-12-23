/**
 * @vitest-environment jsdom
 */
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useCommittedKeyGuard } from "./use-committed-key-guard";

function renderGuard() {
  return renderHook(({ shownKey }) => useCommittedKeyGuard(shownKey), {
    initialProps: { shownKey: "a" },
  });
}

describe("useCommittedKeyGuard", () => {
  it("holds for the key on screen", () => {
    const { result } = renderGuard();

    expect(result.current()).toBe(true);
  });

  it("stops holding for a key the component moved away from", () => {
    const { result, rerender } = renderGuard();
    const isA = result.current;

    rerender({ shownKey: "b" });

    expect(isA()).toBe(false);
    expect(result.current()).toBe(true);
  });

  it("holds again once the component returns to the key", () => {
    const { result, rerender } = renderGuard();
    const isA = result.current;

    rerender({ shownKey: "b" });
    rerender({ shownKey: "a" });

    expect(isA()).toBe(true);
  });

  it("keeps the same guard while the key stays the same", () => {
    const { result, rerender } = renderGuard();
    const first = result.current;

    rerender({ shownKey: "a" });

    expect(result.current).toBe(first);
  });

  it("stops holding after unmount", () => {
    const { result, unmount } = renderGuard();

    unmount();

    expect(result.current()).toBe(false);
  });
});
