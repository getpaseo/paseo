import { describe, expect, it } from "vitest";
import type { DaemonServerInfo } from "@/stores/session-store";
import { isDictationReadyForServerInfo } from "./use-is-dictation-ready";

function serverInfoWithDictation(enabled: boolean, reason = ""): DaemonServerInfo {
  return {
    serverId: "srv-1",
    hostname: "devbox",
    version: "0.23.0",
    capabilities: {
      voice: {
        dictation: { enabled, reason },
        voice: { enabled: false, reason: "" },
      },
    },
  };
}

describe("isDictationReadyForServerInfo", () => {
  it("allows starting dictation while offline or before serverInfo arrives", () => {
    expect(isDictationReadyForServerInfo(null)).toBe(true);
    expect(isDictationReadyForServerInfo(undefined)).toBe(true);
  });

  it("allows starting dictation on legacy hosts without voice capability metadata", () => {
    expect(
      isDictationReadyForServerInfo({
        serverId: "srv-1",
        hostname: "devbox",
        version: "0.20.0",
      }),
    ).toBe(true);
  });

  it("allows starting dictation when host config enables dictation", () => {
    expect(isDictationReadyForServerInfo(serverInfoWithDictation(true))).toBe(true);
  });

  it("blocks starting dictation only when host config explicitly disables it", () => {
    expect(
      isDictationReadyForServerInfo(
        serverInfoWithDictation(false, "Dictation is disabled on this host."),
      ),
    ).toBe(false);
  });
});
