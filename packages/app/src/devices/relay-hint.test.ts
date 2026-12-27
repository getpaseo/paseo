import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { describeRelay } from "./relay-hint";

const connected: DaemonRelayStatus = {
  enabled: true,
  endpoint: "relay.paseo.sh:443",
  publicEndpoint: "relay.paseo.sh:443",
  useTls: true,
  publicUseTls: true,
  state: "connected",
  isDefaultEndpoint: true,
};
const custom = { isDefaultEndpoint: false, endpoint: "relay.example.com:443" };

describe("describeRelay", () => {
  it.each<[string, Partial<DaemonRelayStatus>, ReturnType<typeof describeRelay>]>([
    ["connected", {}, { text: "Connected" }],
    ["connected to a custom relay", custom, { text: "Connected · relay.example.com" }],
    [
      "connected to a custom relay on another port",
      { ...custom, endpoint: "10.0.0.4:8787" },
      { text: "Connected · 10.0.0.4:8787" },
    ],
    ["connecting", { state: "connecting" }, { text: "Connecting...", status: "busy" }],
    ["reconnecting", { state: "reconnecting" }, { text: "Reconnecting...", status: "busy" }],
    ["unreachable", { state: "error" }, { text: "Can't connect", status: "error" }],
    ["off", { enabled: false, state: "off" }, { text: "Off" }],
    [
      "off with a custom relay",
      { ...custom, enabled: false, state: "off" },
      { text: "Off · relay.example.com" },
    ],
    [
      "locked on and connecting",
      { state: "connecting", lockedBy: "launch", lockedBySource: "--relay" },
      { text: "Connecting... · Set by --relay", status: "busy" },
    ],
    [
      "locked on and connected",
      { lockedBy: "launch", lockedBySource: "--relay" },
      { text: "Connected · Set by --relay" },
    ],
    [
      "locked on and connected to a custom relay",
      { ...custom, lockedBy: "launch", lockedBySource: "--relay" },
      { text: "Connected · relay.example.com · Set by --relay" },
    ],
    [
      "locked on and unreachable",
      { state: "error", lockedBy: "launch", lockedBySource: "--relay" },
      { text: "Can't connect · Set by --relay", status: "error" },
    ],
    [
      "locked off by a named source",
      { enabled: false, state: "off", lockedBy: "launch", lockedBySource: "PASEO_RELAY_ENABLED" },
      { text: "Set by PASEO_RELAY_ENABLED" },
    ],
    [
      "locked off by an unnamed source",
      { enabled: false, state: "off", lockedBy: "launch" },
      { text: "Set by PASEO_RELAY_ENABLED or --relay" },
    ],
  ])("describes Relay that is %s", (_name, status, hint) => {
    expect(describeRelay({ ...connected, ...status }, i18n.t)).toEqual(hint);
  });
});
