// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceEventEmitter } from "react-native";
import { subscribeToNetworkRecovery as subscribeDefault } from "./network-change-listener";
import { subscribeToNetworkRecovery as subscribeWeb } from "./network-change-listener.web";
import {
  NETWORK_RECOVERY_EVENT,
  NETWORK_RECOVERY_SETTLE_MS,
  subscribeToNetworkRecovery as subscribeGpui,
} from "./network-change-listener.gpui";

afterEach(() => {
  vi.useRealTimers();
  DeviceEventEmitter.removeAllListeners(NETWORK_RECOVERY_EVENT);
});

describe("subscribeToNetworkRecovery", () => {
  it("is a clean no-op on mobile default", () => {
    const onRecovery = vi.fn();
    const unsubscribe = subscribeDefault(onRecovery);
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

  it("coalesces rapid networkDidChange bursts into one callback after settle delay on GPUI", () => {
    vi.useFakeTimers();
    const onRecovery = vi.fn();
    const unsubscribe = subscribeGpui(onRecovery);

    DeviceEventEmitter.emit(NETWORK_RECOVERY_EVENT);
    vi.advanceTimersByTime(NETWORK_RECOVERY_SETTLE_MS - 100);
    expect(onRecovery).not.toHaveBeenCalled();

    // A second burst restarts the settle timer.
    DeviceEventEmitter.emit(NETWORK_RECOVERY_EVENT);
    vi.advanceTimersByTime(NETWORK_RECOVERY_SETTLE_MS - 1);
    expect(onRecovery).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onRecovery).toHaveBeenCalledTimes(1);

    // Subsequent isolated burst fires again after settle delay.
    DeviceEventEmitter.emit(NETWORK_RECOVERY_EVENT);
    vi.advanceTimersByTime(NETWORK_RECOVERY_SETTLE_MS);
    expect(onRecovery).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it("cancels pending timer and removes listener on unsubscribe on GPUI", () => {
    vi.useFakeTimers();
    const onRecovery = vi.fn();
    const unsubscribe = subscribeGpui(onRecovery);

    DeviceEventEmitter.emit(NETWORK_RECOVERY_EVENT);
    vi.advanceTimersByTime(NETWORK_RECOVERY_SETTLE_MS - 1);
    unsubscribe();

    vi.advanceTimersByTime(NETWORK_RECOVERY_SETTLE_MS * 2);
    DeviceEventEmitter.emit(NETWORK_RECOVERY_EVENT);
    vi.advanceTimersByTime(NETWORK_RECOVERY_SETTLE_MS * 2);
    expect(onRecovery).not.toHaveBeenCalled();
  });
});
