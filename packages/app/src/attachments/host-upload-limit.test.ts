import { describe, expect, it } from "vitest";
import type { ActiveConnection, HostRuntimeSnapshot } from "@/runtime/host-runtime";
import { getUploadMaxBytes } from "./host-upload-limit";
import { RELAY_UPLOAD_MAX_BYTES } from "./upload-limit";

const relay: ActiveConnection = { type: "relay", endpoint: "relay.test:443", display: "relay" };
const direct: ActiveConnection = {
  type: "directTcp",
  endpoint: "100.64.0.1:6767",
  display: "100.64.0.1:6767",
};

function hosts(connections: Record<string, ActiveConnection>) {
  return {
    getSnapshot: (serverId: string) =>
      ({ activeConnection: connections[serverId] ?? null }) as HostRuntimeSnapshot,
  };
}

function via(originServerId: string): ActiveConnection {
  return { type: "routed", endpoint: originServerId, display: `via ${originServerId}` };
}

describe("host upload limit", () => {
  it("limits a host reached over relay", () => {
    expect(getUploadMaxBytes("host", hosts({ host: relay }))).toBe(RELAY_UPLOAD_MAX_BYTES);
  });

  it("sets no limit on a host reached directly", () => {
    expect(getUploadMaxBytes("host", hosts({ host: direct }))).toBeNull();
  });

  it("applies the origin's connection to a host reached through it", () => {
    const viaRelay = hosts({ host: via("origin"), origin: relay });
    const viaDirect = hosts({ host: via("origin"), origin: direct });

    expect(getUploadMaxBytes("host", viaRelay)).toBe(RELAY_UPLOAD_MAX_BYTES);
    expect(getUploadMaxBytes("host", viaDirect)).toBeNull();
  });
});
