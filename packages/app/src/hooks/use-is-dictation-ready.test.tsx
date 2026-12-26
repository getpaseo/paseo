// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useSessionStore, type DaemonServerInfo } from "@/stores/session-store";
import { useIsDictationReady } from "./use-is-dictation-ready";

const SERVER_ID = "srv-dictation-ready-test";

function setServerInfo(serverInfo: DaemonServerInfo | null) {
  useSessionStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [SERVER_ID]: {
        ...state.sessions[SERVER_ID],
        serverInfo,
      } as (typeof state.sessions)[string],
    },
  }));
}

afterEach(() => {
  useSessionStore.setState((state) => {
    const { [SERVER_ID]: _removed, ...rest } = state.sessions;
    return { sessions: rest };
  });
});

describe("useIsDictationReady", () => {
  it("allows offline start when no host session or serverInfo is loaded yet", () => {
    const { result } = renderHook(() => useIsDictationReady({ serverId: SERVER_ID }));
    expect(result.current).toBe(true);
  });

  it("allows start when host capabilities omit voice or enable dictation", () => {
    setServerInfo({ serverId: SERVER_ID, hostname: "host", version: "1.0.0" });
    const legacy = renderHook(() => useIsDictationReady({ serverId: SERVER_ID }));
    expect(legacy.result.current).toBe(true);

    setServerInfo({
      serverId: SERVER_ID,
      hostname: "host",
      version: "1.0.0",
      capabilities: {
        voice: {
          dictation: { enabled: true, reason: "" },
          voice: { enabled: false, reason: "Disabled" },
        },
      },
    });
    const enabled = renderHook(() => useIsDictationReady({ serverId: SERVER_ID }));
    expect(enabled.result.current).toBe(true);
  });

  it("blocks start when host config explicitly disables dictation", () => {
    setServerInfo({
      serverId: SERVER_ID,
      hostname: "host",
      version: "1.0.0",
      capabilities: {
        voice: {
          dictation: { enabled: false, reason: "Dictation is disabled on this host." },
          voice: { enabled: false, reason: "Disabled" },
        },
      },
    });

    const { result } = renderHook(() => useIsDictationReady({ serverId: SERVER_ID }));
    expect(result.current).toBe(false);
  });
});
