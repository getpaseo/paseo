import { describe, expect, it, onTestFinished } from "vitest";
import { overlays, type KeyboardInputEvent, type OverlayEntry } from "./overlays";
import {
  createGpuiOverlayFocusSession,
  isRestoringOverlayFocus,
  type GpuiFocusWindow,
  type GpuiSavedFocus,
} from "./overlay-registration.gpui";

function createFakeFocusWindow(options: { hasTarget?: boolean; rejectRestore?: boolean } = {}) {
  const events: string[] = [];
  let nextClaim = 1;
  const saved: GpuiSavedFocus[] = [];

  const window: GpuiFocusWindow = {
    saveFocus(saveOptions) {
      const claimId = nextClaim++;
      const hasTarget = options.hasTarget ?? true;
      events.push(
        `save:${claimId}:take=${Boolean(saveOptions?.takeModalRestore)}:has=${hasTarget}`,
      );
      let settled = false;
      const handle: GpuiSavedFocus = {
        hasTarget,
        restore() {
          if (settled) {
            events.push(`restore-ignored:${claimId}`);
            return Promise.resolve(false);
          }
          settled = true;
          events.push(`restore:${claimId}`);
          if (options.rejectRestore) {
            return Promise.reject(new Error("window closed"));
          }
          return Promise.resolve(hasTarget);
        },
        discard() {
          if (settled) {
            events.push(`discard-ignored:${claimId}`);
            return;
          }
          settled = true;
          events.push(`discard:${claimId}`);
        },
      };
      saved.push(handle);
      return handle;
    },
  };

  return { window, events, saved };
}

function createFakeEvent(key: string): KeyboardInputEvent {
  return {
    key,
    code: key,
    repeat: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault() {},
    stopPropagation() {},
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("GPUI overlay focus session", () => {
  it("claims modal restore once on open and restores saved focus on close", async () => {
    const { window, events } = createFakeFocusWindow({ hasTarget: true });
    const session = createGpuiOverlayFocusSession({
      manageFocus: true,
      getWindow: () => window,
      getRestoreTarget: () => null,
    });

    session.capture();
    // Repeated captures while active reuse the initial snapshot and claim.
    session.capture();
    expect(events).toEqual(["save:1:take=true:has=true"]);

    const entry: OverlayEntry = {
      manageFocus: true,
      getLayer: () => 10,
      getKeys: () => ["Escape"],
      onKeyDown: () => false,
    };
    const remove = overlays.register(entry);
    onTestFinished(remove);

    remove();
    await session.release({ restoreFocus: true, topAfterRemove: overlays.getTop() });
    expect(events).toEqual(["save:1:take=true:has=true", "restore:1"]);
    expect(isRestoringOverlayFocus()).toBe(false);
  });

  it("discards the modal claim without restoring when manageFocus is false or restoreFocus is false", async () => {
    const managed = createFakeFocusWindow({ hasTarget: true });
    const managedSession = createGpuiOverlayFocusSession({
      manageFocus: true,
      getWindow: () => managed.window,
      getRestoreTarget: () => null,
    });
    managedSession.capture();
    await managedSession.release({ restoreFocus: false, topAfterRemove: undefined });
    expect(managed.events).toEqual(["save:1:take=true:has=true", "discard:1"]);
    expect(isRestoringOverlayFocus()).toBe(false);

    const keyOnly = createFakeFocusWindow({ hasTarget: true });
    const keyOnlySession = createGpuiOverlayFocusSession({
      manageFocus: false,
      getWindow: () => keyOnly.window,
      getRestoreTarget: () => null,
    });
    keyOnlySession.capture();
    await keyOnlySession.release({ restoreFocus: true, topAfterRemove: undefined });
    expect(keyOnly.events).toEqual([]);
  });

  it("discards the saved claim instead of fighting an upper overlay still on top", async () => {
    const { window, events } = createFakeFocusWindow({ hasTarget: true });
    const upperRelease = overlays.register({
      manageFocus: true,
      getLayer: () => 20,
      getKeys: () => ["Escape"],
      onKeyDown: () => false,
    });
    onTestFinished(upperRelease);

    const session = createGpuiOverlayFocusSession({
      manageFocus: true,
      getWindow: () => window,
      getRestoreTarget: () => null,
    });
    session.capture();
    // Simulate closing when `topAfterRemove` does not match the current top overlay.
    await session.release({
      restoreFocus: true,
      topAfterRemove: undefined,
    });
    expect(events).toEqual(["save:1:take=true:has=true", "discard:1"]);
    upperRelease();
  });

  it("discards the native claim and focuses an explicit restoreFocusRef target", async () => {
    const { window, events } = createFakeFocusWindow({ hasTarget: true });
    let focused = false;
    let restoringDuringFocus = false;
    const explicitTarget = {
      focus() {
        focused = true;
        restoringDuringFocus = isRestoringOverlayFocus();
      },
    };
    const session = createGpuiOverlayFocusSession({
      manageFocus: true,
      getWindow: () => window,
      getRestoreTarget: () => explicitTarget,
    });

    session.capture();
    await session.release({ restoreFocus: true, topAfterRemove: overlays.getTop() });

    expect(events).toEqual(["save:1:take=true:has=true", "discard:1"]);
    expect(focused).toBe(true);
    expect(restoringDuringFocus).toBe(true);
    expect(isRestoringOverlayFocus()).toBe(false);
  });

  it("keeps isRestoringOverlayFocus true while async native restore is pending and resets on rejection", async () => {
    const deferred = createDeferred<boolean>();
    const window: GpuiFocusWindow = {
      saveFocus: () => ({
        hasTarget: true,
        restore: () => deferred.promise,
        discard: () => {},
      }),
    };
    const session = createGpuiOverlayFocusSession({
      manageFocus: true,
      getWindow: () => window,
      getRestoreTarget: () => null,
    });

    session.capture();
    const pending = session.release({ restoreFocus: true, topAfterRemove: overlays.getTop() });
    expect(isRestoringOverlayFocus()).toBe(true);

    deferred.reject(new Error("window torn down"));
    await pending;
    expect(isRestoringOverlayFocus()).toBe(false);
  });

  it("tracks overlapping async restores with a ref count so the first settling never clears the second", async () => {
    const first = createDeferred<boolean>();
    const second = createDeferred<boolean>();
    let index = 0;
    const promises = [first.promise, second.promise];
    const window: GpuiFocusWindow = {
      saveFocus: () => {
        const promise = promises[index++];
        return {
          hasTarget: true,
          restore: () => promise,
          discard: () => {},
        };
      },
    };

    const s1 = createGpuiOverlayFocusSession({
      manageFocus: true,
      getWindow: () => window,
      getRestoreTarget: () => null,
    });
    const s2 = createGpuiOverlayFocusSession({
      manageFocus: true,
      getWindow: () => window,
      getRestoreTarget: () => null,
    });
    s1.capture();
    s2.capture();

    const p1 = s1.release({ restoreFocus: true, topAfterRemove: overlays.getTop() });
    const p2 = s2.release({ restoreFocus: true, topAfterRemove: overlays.getTop() });
    expect(isRestoringOverlayFocus()).toBe(true);

    first.resolve(true);
    await p1;
    expect(isRestoringOverlayFocus()).toBe(true);

    second.resolve(true);
    await p2;
    expect(isRestoringOverlayFocus()).toBe(false);
  });

  it("discards without toggling restoring flag when no view held focus at open time", async () => {
    const { window, events } = createFakeFocusWindow({ hasTarget: false });
    const session = createGpuiOverlayFocusSession({
      manageFocus: true,
      getWindow: () => window,
      getRestoreTarget: () => null,
    });

    session.capture();
    const pending = session.release({ restoreFocus: true, topAfterRemove: overlays.getTop() });
    expect(isRestoringOverlayFocus()).toBe(false);
    await pending;
    expect(events).toEqual(["save:1:take=true:has=false", "discard:1"]);
  });

  it("registers overlay keys cleanly and suppresses dispatch when a higher layer overrides", () => {
    const received: string[] = [];
    const remove = overlays.register({
      manageFocus: true,
      getLayer: () => 5,
      getKeys: () => ["Escape", "Enter"],
      onKeyDown: (event) => {
        received.push(event.key);
        return true;
      },
    });
    onTestFinished(remove);

    expect(overlays.dispatch(createFakeEvent("Enter"))).toBe(true);
    expect(received).toEqual(["Enter"]);
    remove();
    expect(overlays.dispatch(createFakeEvent("Enter"))).toBe(false);
  });
});
