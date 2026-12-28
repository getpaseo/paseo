import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import { resolveRelayControlState, type RelayControlStateInput } from "./relay-state";

const connected: DaemonRelayStatus = {
  enabled: true,
  endpoint: "relay.paseo.sh:443",
  publicEndpoint: "relay.paseo.sh:443",
  useTls: true,
  publicUseTls: true,
  state: "connected",
  isDefaultEndpoint: true,
};
const off: DaemonRelayStatus = { ...connected, enabled: false, state: "off" };
const failing: DaemonRelayStatus = {
  ...connected,
  state: "error",
  lastError: "Relay hostname could not be resolved",
};

function resolve(input: Partial<RelayControlStateInput>) {
  return resolveRelayControlState({
    status: undefined,
    statusUpdatedAt: 0,
    statusError: false,
    changePending: false,
    changeError: null,
    refreshPending: false,
    refreshError: false,
    refreshSubmittedAt: 0,
    ...input,
  });
}

describe("resolveRelayControlState", () => {
  it("has no value while the first status is still loading", () => {
    expect(resolve({})).toMatchObject({
      value: null,
      showSwitch: true,
      switchDisabled: true,
      showRefresh: false,
      error: null,
    });
  });

  it("offers only Refresh when the first status could not be read", () => {
    expect(resolve({ statusError: true })).toMatchObject({
      showSwitch: false,
      showRefresh: true,
      refreshDisabled: false,
      error: { kind: "request", key: "devices.relay.statusError" },
    });
  });

  it.each([
    ["connected", connected, true],
    ["off", off, false],
  ])("shows a working switch and no Refresh while %s", (_name, status, value) => {
    expect(resolve({ status })).toMatchObject({
      value,
      switchDisabled: false,
      showRefresh: false,
      error: null,
    });
  });

  it("says why the relay cannot be reached and offers Refresh", () => {
    expect(resolve({ status: failing })).toMatchObject({
      value: true,
      switchDisabled: false,
      showRefresh: true,
      error: { kind: "relay", reason: "Relay hostname could not be resolved" },
    });
  });

  it("says why a dropped connection is reconnecting, without Refresh", () => {
    const status = { ...failing, state: "reconnecting" as const, lastError: "Relay closed" };
    expect(resolve({ status })).toMatchObject({
      showRefresh: false,
      error: { kind: "relay", reason: "Relay closed" },
    });
  });

  it("does not repeat an old relay error once Relay is off", () => {
    expect(resolve({ status: { ...off, lastError: "Relay closed" } }).error).toBeNull();
  });

  it("keeps the switch in place and disabled when a launch setting fixed Relay", () => {
    expect(resolve({ status: { ...off, lockedBy: "launch" } })).toMatchObject({
      value: false,
      showSwitch: true,
      switchDisabled: true,
    });
  });

  it.each([
    { from: off, changeEnabled: true, state: "connecting" },
    { from: failing, changeEnabled: false, state: "off" },
  ])("shows $state while the change is in flight", ({ from, changeEnabled, state }) => {
    const control = resolve({ status: from, changePending: true, changeEnabled });
    expect(control).toMatchObject({ value: changeEnabled, switchDisabled: true, error: null });
    expect(control.shown?.state).toBe(state);
  });

  it.each([
    { status: off, changeEnabled: true, key: "devices.relay.turnOnError" },
    { status: connected, changeEnabled: false, key: "devices.relay.turnOffError" },
  ])("returns to the host's value and says $key", ({ status, changeEnabled, key }) => {
    const changeError = new Error("Permission denied");
    expect(resolve({ status, changeEnabled, changeError })).toMatchObject({
      value: status.enabled,
      switchDisabled: false,
      error: { kind: "request", key, reason: "Permission denied" },
    });
  });

  it("drops a failed refresh once a newer status arrives", () => {
    const failed = { status: failing, refreshError: true, refreshSubmittedAt: 2_000 };
    expect(resolve({ ...failed, statusUpdatedAt: 1_000 }).error).toEqual({
      kind: "request",
      key: "devices.relay.statusError",
    });
    expect(resolve({ ...failed, statusUpdatedAt: 3_000 }).error).toEqual({
      kind: "relay",
      reason: "Relay hostname could not be resolved",
    });
  });
});
