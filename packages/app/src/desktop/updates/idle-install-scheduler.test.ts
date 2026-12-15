import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdleInstallScheduler, IDLE_INSTALL_SETTLE_MS } from "./idle-install-scheduler";

describe("createIdleInstallScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits the settle window before triggering install and ignores duplicate ready syncs", () => {
    const onInstall = vi.fn();
    const scheduler = createIdleInstallScheduler({
      isReadyToInstall: () => true,
      onInstall,
    });

    scheduler.sync(true);
    vi.advanceTimersByTime(IDLE_INSTALL_SETTLE_MS - 1);
    expect(onInstall).not.toHaveBeenCalled();

    // Repeated ready syncs must not reset the pending settle timer.
    scheduler.sync(true);
    vi.advanceTimersByTime(1);
    expect(onInstall).toHaveBeenCalledTimes(1);
  });

  it("cancels the pending install if work resumes before the settle window completes", () => {
    const onInstall = vi.fn();
    const scheduler = createIdleInstallScheduler({
      isReadyToInstall: () => true,
      onInstall,
    });

    scheduler.sync(true);
    vi.advanceTimersByTime(IDLE_INSTALL_SETTLE_MS / 2);
    scheduler.sync(false);

    vi.advanceTimersByTime(IDLE_INSTALL_SETTLE_MS * 2);
    expect(onInstall).not.toHaveBeenCalled();
  });

  it("re-checks live readiness when the timer fires", () => {
    let stillReady = true;
    const onInstall = vi.fn();
    const scheduler = createIdleInstallScheduler({
      isReadyToInstall: () => stillReady,
      onInstall,
    });

    scheduler.sync(true);
    stillReady = false;
    vi.advanceTimersByTime(IDLE_INSTALL_SETTLE_MS);
    expect(onInstall).not.toHaveBeenCalled();
  });

  it("cancels any armed timer on dispose", () => {
    const onInstall = vi.fn();
    const scheduler = createIdleInstallScheduler({
      isReadyToInstall: () => true,
      onInstall,
    });

    scheduler.sync(true);
    scheduler.dispose();
    vi.advanceTimersByTime(IDLE_INSTALL_SETTLE_MS * 2);
    expect(onInstall).not.toHaveBeenCalled();
  });
});
