import { describe, expect, it } from "vitest";
import { resolveHostVersionHint } from "./sidebar-help-menu";

describe("resolveHostVersionHint", () => {
  it("keeps a cached daemon version visible across disconnect and reconnect", () => {
    expect(
      resolveHostVersionHint({
        isConnected: true,
        daemonVersion: "0.23.0",
        offlineLabel: "Offline",
      }),
    ).toBe("v0.23.0");

    expect(
      resolveHostVersionHint({
        isConnected: false,
        daemonVersion: "0.23.0",
        offlineLabel: "Offline",
      }),
    ).toBe("v0.23.0");

    expect(
      resolveHostVersionHint({
        isConnected: true,
        daemonVersion: "0.24.0",
        offlineLabel: "Offline",
      }),
    ).toBe("v0.24.0");
  });

  it("falls back to Offline only when disconnected with no known version", () => {
    expect(
      resolveHostVersionHint({
        isConnected: false,
        daemonVersion: null,
        offlineLabel: "Offline",
      }),
    ).toBe("Offline");
    expect(
      resolveHostVersionHint({
        isConnected: false,
        daemonVersion: "   ",
        offlineLabel: "Offline",
      }),
    ).toBe("Offline");
    expect(
      resolveHostVersionHint({
        isConnected: true,
        daemonVersion: null,
        offlineLabel: "Offline",
      }),
    ).toBe("—");
  });
});
