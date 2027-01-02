// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { useSessionStore } from "@/stores/session-store";
import { useActiveAgentProfile } from "./use-active-agent-profile";

const SERVER_ID = "host-1";

const LIVE_PROFILES: AgentProfile[] = [
  { id: "dev", name: "Staff Developer", icon: "rocket", color: "green", provider: "claude" },
];

vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfigData: () => ({ agentProfiles: LIVE_PROFILES }),
}));

function setHostFeatures(features: Record<string, boolean>) {
  useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: SERVER_ID,
    version: "0.21.3",
    features,
  });
}

describe("useActiveAgentProfile host gate", () => {
  beforeEach(() => {
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
  });

  afterEach(() => {
    useSessionStore.getState().clearSession(SERVER_ID);
  });

  it("resolves a staged profile on a daemon that attributes profiles", () => {
    setHostFeatures({ agentProfiles: true, agentProfileAttribution: true });

    const { result } = renderHook(() =>
      useActiveAgentProfile({ serverId: SERVER_ID, profileId: "dev" }),
    );

    expect(result.current).toEqual({
      id: "dev",
      name: "Staff Developer",
      icon: "rocket",
      color: "green",
    });
  });

  it("shows nothing on a daemon that predates attribution, for staged and stored profiles", () => {
    setHostFeatures({ agentProfiles: true, agentConfigApply: true });

    const staged = renderHook(() =>
      useActiveAgentProfile({ serverId: SERVER_ID, profileId: "dev" }),
    );
    const stored = renderHook(() =>
      useActiveAgentProfile({
        serverId: SERVER_ID,
        stored: { id: "dev", name: "Developer" },
      }),
    );

    expect(staged.result.current).toBeNull();
    expect(stored.result.current).toBeNull();
  });
});
