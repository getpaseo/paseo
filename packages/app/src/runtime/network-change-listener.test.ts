// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceEventEmitter } from "react-native";
import { subscribeToNetworkRecovery as subscribeWeb } from "./network-change-listener.web";
import { subscribeToNetworkRecovery as subscribeGpui } from "./network-change-listener.gpui";

afterEach(() => {
  vi.useRealTimers();
  DeviceEventEmitter.removeAllListeners("networkDidChange");
});

describe("subscribeToNetworkRecovery", () => {
  it("is a clean no-op on mobile default while active", async () => {
    const { subscribeToNetworkRecovery: subscribeDefault } = await vi.importActual<
      typeof import("./network-change-listener")
    >("./network-change-listener.ts");
    vi.useFakeTimers();
    const onRecovery = vi.fn();
    const unsubscribe = subscribeDefault(onRecovery);

    window.dispatchEvent(new Event("online"));
    DeviceEventEmitter.emit("networkDidChange");
    vi.advanceTimersByTime(1000);
    expect(onRecovery).not.toHaveBeenCalled();

    unsubscribe();
    expect(onRecovery).not.toHaveBeenCalled();
  });

  it("invokes callback on window online event and stops after unsubscribe on web", () => {
    const onRecovery = vi.fn();
    const unsubscribe = subscribeWeb(onRecovery);

    window.dispatchEvent(new Event("offline"));
    expect(onRecovery).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("online"));
    expect(onRecovery).toHaveBeenCalledTimes(1);

    unsubscribe();
    window.dispatchEvent(new Event("online"));
    expect(onRecovery).toHaveBeenCalledTimes(1);
  });

  it("coalesces rapid networkDidChange bursts into one callback after 500 ms on GPUI", () => {
    vi.useFakeTimers();
    const onRecovery = vi.fn();
    const unsubscribe = subscribeGpui(onRecovery);

    DeviceEventEmitter.emit("networkDidChange");
    vi.advanceTimersByTime(400);
    expect(onRecovery).not.toHaveBeenCalled();

    // A second burst restarts the 500 ms settle timer.
    DeviceEventEmitter.emit("networkDidChange");
    vi.advanceTimersByTime(499);
    expect(onRecovery).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onRecovery).toHaveBeenCalledTimes(1);

    // Subsequent isolated burst fires again after 500 ms.
    DeviceEventEmitter.emit("networkDidChange");
    vi.advanceTimersByTime(500);
    expect(onRecovery).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it("cancels pending timer and removes listener on unsubscribe on GPUI", () => {
    vi.useFakeTimers();
    const onRecovery = vi.fn();
    const unsubscribe = subscribeGpui(onRecovery);

    DeviceEventEmitter.emit("networkDidChange");
    vi.advanceTimersByTime(499);
    unsubscribe();

    vi.advanceTimersByTime(1000);
    DeviceEventEmitter.emit("networkDidChange");
    vi.advanceTimersByTime(1000);
    expect(onRecovery).not.toHaveBeenCalled();
  });
});
