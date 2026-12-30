import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquirePluginLocationPublisher,
  getPluginLocation,
  publishPluginLocation,
  releasePluginLocationPublisher,
  subscribePluginLocation,
} from "./location";

const location = {
  serverId: "host-1",
  workspaceId: "workspace-1",
  agentId: "agent-1",
  tabKind: "agent",
  tabTargetId: "agent-1",
  panelId: null,
};

afterEach(() => {
  vi.useRealTimers();
  publishPluginLocation(null);
});

describe("plugin location", () => {
  it("notifies only when a field changes", () => {
    const listener = vi.fn();
    const unsubscribe = subscribePluginLocation(listener);
    publishPluginLocation(location);
    publishPluginLocation({ ...location });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("defers clearing across a host remount instead of churning null and back", () => {
    vi.useFakeTimers();
    publishPluginLocation(location);
    acquirePluginLocationPublisher();
    releasePluginLocationPublisher();

    vi.advanceTimersByTime(100);
    acquirePluginLocationPublisher();
    publishPluginLocation({ ...location });
    vi.advanceTimersByTime(1000);
    expect(getPluginLocation()).toEqual(location);

    releasePluginLocationPublisher();
    vi.advanceTimersByTime(249);
    expect(getPluginLocation()).toEqual(location);
    vi.advanceTimersByTime(1);
    expect(getPluginLocation()).toBeNull();
  });
});
