/**
 * @vitest-environment jsdom
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useAggregatedAgents } from "./use-aggregated-agents";

describe("useAggregatedAgents demand", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("stays off the host runtime while the caller has no demand", () => {
    const subscribeAll = vi.spyOn(getHostRuntimeStore(), "subscribeAll");

    const { result } = renderHook(() => useAggregatedAgents({ demand: false }));

    expect(subscribeAll).not.toHaveBeenCalled();
    expect(result.current.agents).toEqual([]);
  });

  it("subscribes when demand starts and lets go when it ends", () => {
    const unsubscribe = vi.fn();
    const subscribeAll = vi
      .spyOn(getHostRuntimeStore(), "subscribeAll")
      .mockImplementation(() => unsubscribe);
    let demand = false;

    const { rerender } = renderHook(() => useAggregatedAgents({ demand }));
    expect(subscribeAll).not.toHaveBeenCalled();

    demand = true;
    act(() => {
      rerender();
    });
    expect(subscribeAll).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();

    demand = false;
    act(() => {
      rerender();
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(subscribeAll).toHaveBeenCalledTimes(1);
  });
});
