import { describe, expect, it } from "vitest";
import {
  ACTIVITY_HEARTBEAT_THROTTLE_MS,
  createClientActivityTracker,
  type HeartbeatClient,
  type HeartbeatPayload,
} from "./client-activity-tracker";
import {
  bindWebWindowActivity,
  type WebWindowEvent,
  type WebWindowPort,
} from "./web-window-activity";

const START_MS = new Date("2026-04-19T10:00:00.000Z").getTime();

interface FakeWebWindow extends WebWindowPort {
  visible: boolean;
  focused: boolean;
  emit(event: WebWindowEvent): void;
  listenerCount(): number;
}

function createFakeWebWindow(input: { visible: boolean; focused: boolean }): FakeWebWindow {
  const listeners = new Map<WebWindowEvent, Set<() => void>>();
  const fake: FakeWebWindow = {
    visible: input.visible,
    focused: input.focused,
    isVisible: () => fake.visible,
    isFocused: () => fake.focused,
    subscribe(event, listener) {
      const eventListeners = listeners.get(event) ?? new Set();
      eventListeners.add(listener);
      listeners.set(event, eventListeners);
      return () => eventListeners.delete(listener);
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    listenerCount() {
      let count = 0;
      for (const eventListeners of listeners.values()) count += eventListeners.size;
      return count;
    },
  };
  return fake;
}

interface RecordingHeartbeatClient extends HeartbeatClient {
  readonly recordedHeartbeats: HeartbeatPayload[];
}

function createRecordingHeartbeatClient(): RecordingHeartbeatClient {
  const recordedHeartbeats: HeartbeatPayload[] = [];
  return {
    isConnected: true,
    recordedHeartbeats,
    sendHeartbeat(payload) {
      recordedHeartbeats.push(payload);
    },
  };
}

interface WindowState {
  visible: boolean;
  focused: boolean;
}

const WATCHING: WindowState = { visible: true, focused: true };
const UNFOCUSED: WindowState = { visible: true, focused: false };

function bindToFakeWindow(input: { tracker: WindowState; window: WindowState }): {
  client: RecordingHeartbeatClient;
  webWindow: FakeWebWindow;
  clock: { now(): number; advance(ms: number): void };
  dispose: () => void;
} {
  let t = START_MS;
  const clock = {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
  };
  const client = createRecordingHeartbeatClient();
  const tracker = createClientActivityTracker({
    client,
    deviceType: "web",
    initialFocusedAgentId: "agent-1",
    initialFocusedTerminalId: null,
    initialAppVisible: input.tracker.visible,
    initialAppFocused: input.tracker.focused,
    now: clock.now,
  });
  const webWindow = createFakeWebWindow(input.window);
  const dispose = bindWebWindowActivity(tracker, webWindow);
  return { client, webWindow, clock, dispose };
}

describe("web window activity", () => {
  it("a window blur while the page stays visible reports only lost focus, right away", () => {
    const { client, webWindow, clock } = bindToFakeWindow({
      tracker: WATCHING,
      window: WATCHING,
    });

    clock.advance(1_000);
    webWindow.focused = false;
    webWindow.emit("blur");

    expect(client.recordedHeartbeats).toEqual([
      expect.objectContaining({
        focusedAgentId: "agent-1",
        appVisible: true,
        appFocused: false,
        appVisibilityChangedAt: new Date(START_MS).toISOString(),
      }),
    ]);
  });

  it("a window focus reports the app as focused again right away", () => {
    const { client, webWindow, clock } = bindToFakeWindow({
      tracker: UNFOCUSED,
      window: UNFOCUSED,
    });

    clock.advance(1_000);
    webWindow.focused = true;
    webWindow.emit("focus");

    const focusedAt = new Date(START_MS + 1_000).toISOString();
    expect(client.recordedHeartbeats).toEqual([
      expect.objectContaining({
        focusedAgentId: "agent-1",
        appVisible: true,
        appFocused: true,
        lastActivityAt: focusedAt,
      }),
      expect.objectContaining({ appFocused: true, lastActivityAt: focusedAt }),
    ]);
  });

  it("a blur that leaves focus inside the page keeps the app focused", () => {
    const { client, webWindow } = bindToFakeWindow({ tracker: WATCHING, window: WATCHING });

    webWindow.emit("blur");

    expect(client.recordedHeartbeats).toEqual([]);
  });

  it("hiding the page reports the app as not visible right away", () => {
    const { client, webWindow } = bindToFakeWindow({ tracker: WATCHING, window: WATCHING });

    webWindow.visible = false;
    webWindow.emit("visibilitychange");

    expect(client.recordedHeartbeats).toEqual([expect.objectContaining({ appVisible: false })]);
  });

  it("binding reports the window's current focus right away", () => {
    const { client } = bindToFakeWindow({ tracker: WATCHING, window: UNFOCUSED });

    expect(client.recordedHeartbeats).toEqual([
      expect.objectContaining({ appVisible: true, appFocused: false }),
    ]);
  });

  it("binding to a window that matches the tracker sends nothing", () => {
    const { client } = bindToFakeWindow({ tracker: WATCHING, window: WATCHING });

    expect(client.recordedHeartbeats).toEqual([]);
  });

  it("pointer, key, wheel and touch input record user activity", () => {
    const { client, webWindow, clock } = bindToFakeWindow({
      tracker: WATCHING,
      window: WATCHING,
    });

    for (const event of ["pointerdown", "keydown", "wheel", "touchstart"] as const) {
      clock.advance(ACTIVITY_HEARTBEAT_THROTTLE_MS);
      webWindow.emit(event);
      expect(client.recordedHeartbeats.at(-1)).toMatchObject({
        lastActivityAt: new Date(clock.now()).toISOString(),
      });
    }
    expect(client.recordedHeartbeats).toHaveLength(4);
  });

  it("disposing removes every window listener", () => {
    const { client, webWindow, dispose } = bindToFakeWindow({
      tracker: WATCHING,
      window: WATCHING,
    });
    expect(webWindow.listenerCount()).toBe(7);

    dispose();
    webWindow.focused = false;
    webWindow.emit("blur");
    webWindow.emit("pointerdown");

    expect(webWindow.listenerCount()).toBe(0);
    expect(client.recordedHeartbeats).toEqual([]);
  });
});
