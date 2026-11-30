import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { describeRelayRow } from "./relay-status";

const baseRelay = {
  enabled: true,
  endpoint: "relay.paseo.sh:443",
  publicEndpoint: "relay.paseo.sh:443",
  useTls: true,
  publicUseTls: true,
};

describe("describeRelayRow", () => {
  it("reports default hint when relay status is absent or lacks live control state", () => {
    expect(describeRelayRow(undefined, i18n.t)).toEqual({
      hint: "No setup, end-to-end encrypted, scan a QR code",
    });
    expect(describeRelayRow(null, i18n.t)).toEqual({
      hint: "No setup, end-to-end encrypted, scan a QR code",
    });
    expect(describeRelayRow(baseRelay, i18n.t)).toEqual({
      hint: "No setup, end-to-end encrypted, scan a QR code",
    });
  });

  it("reports Off when relay is disabled", () => {
    expect(
      describeRelayRow(
        { ...baseRelay, enabled: false, controlConnected: false, controlState: "off" },
        i18n.t,
      ),
    ).toEqual({
      summary: "Off",
      hint: "No setup, end-to-end encrypted, scan a QR code",
    });
  });

  it("reports Connecting while initial control connection is pending", () => {
    expect(
      describeRelayRow(
        { ...baseRelay, controlConnected: false, controlState: "connecting", lastErrorCode: null },
        i18n.t,
      ),
    ).toEqual({
      summary: "Connecting…",
      hint: "No setup, end-to-end encrypted, scan a QR code",
    });
  });

  it("reports Connected when relay control is ready", () => {
    expect(
      describeRelayRow(
        { ...baseRelay, controlConnected: true, controlState: "connected", lastErrorCode: null },
        i18n.t,
      ),
    ).toEqual({
      summary: "Connected",
      hint: "No setup, end-to-end encrypted, scan a QR code",
    });
  });

  it("reports Disconnected and localized error hint when relay control is down", () => {
    expect(
      describeRelayRow(
        {
          ...baseRelay,
          controlConnected: false,
          controlState: "disconnected",
          lastErrorCode: null,
        },
        i18n.t,
      ),
    ).toEqual({
      summary: "Disconnected",
      hint: "Relay control channel is disconnected. Reconnecting…",
      hintStatus: "error",
    });
    expect(
      describeRelayRow(
        {
          ...baseRelay,
          controlConnected: false,
          controlState: "disconnected",
          lastErrorCode: "ready_timeout",
        },
        i18n.t,
      ),
    ).toEqual({
      summary: "Disconnected",
      hint: "Relay control connection timed out waiting for ready.",
      hintStatus: "error",
    });
  });
});
