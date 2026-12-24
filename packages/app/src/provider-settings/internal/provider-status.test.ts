import { describe, expect, it } from "vitest";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { ProviderInstallationState } from "@/components/provider-installation-section";
import { readProviderStatus } from "./provider-status";

function entry(overrides: Partial<ProviderSnapshotEntry> = {}): ProviderSnapshotEntry {
  return { provider: "claude", status: "ready", enabled: true, ...overrides };
}

const unsupported: ProviderInstallationState = { status: "unsupported" };
const notInstalled: ProviderInstallationState = {
  status: "ready",
  installation: { inspection: { status: "not_installed" }, canUpdate: false },
};
const missingToken: ProviderSnapshotEntry["instanceSettings"] = {
  fields: [{ type: "secret", key: "token", label: "OAuth token", required: true }],
  values: {},
  secretStatus: {},
};

function read(
  overrides: Partial<Parameters<typeof readProviderStatus>[0]> = {},
): ReturnType<typeof readProviderStatus> {
  return readProviderStatus({
    entry: entry(),
    installation: unsupported,
    namesSecret: true,
    checking: false,
    removing: false,
    ...overrides,
  });
}

describe("provider status line", () => {
  it("says a running provider is available", () => {
    expect(read()).toEqual({ kind: "available" });
  });

  it("says a check is running, whether the host or this page started it", () => {
    expect(read({ entry: entry({ status: "loading" }) })).toEqual({ kind: "checking" });
    expect(read({ checking: true })).toEqual({ kind: "checking" });
  });

  it("says Not installed from the host's inspection or the provider's status", () => {
    expect(read({ installation: notInstalled })).toEqual({ kind: "notInstalled" });
    expect(read({ entry: entry({ status: "unavailable" }) })).toEqual({ kind: "notInstalled" });
  });

  it("says Disabled for a provider that is switched off, whatever it last reported", () => {
    expect(read({ entry: entry({ enabled: false, status: "error", error: "boom" }) })).toEqual({
      kind: "disabled",
    });
    expect(read({ entry: entry({ enabled: false, status: "unavailable" }) })).toEqual({
      kind: "disabled",
    });
  });

  it("keeps the host's whole error behind an unavailable provider", () => {
    expect(
      read({ entry: entry({ status: "error", error: "  exit code 1\nstack trace  " }) }),
    ).toEqual({ kind: "unavailable", error: "exit code 1\nstack trace" });
    expect(read({ entry: entry({ status: "error" }) })).toEqual({
      kind: "unavailable",
      error: null,
    });
  });

  it("names the required secret in place of the host's error", () => {
    const failing = entry({ status: "error", error: "missing", instanceSettings: missingToken });
    expect(read({ entry: failing })).toEqual({ kind: "secretRequired", field: "OAuth token" });
    // A host whose settings the page cannot set gets its own words.
    expect(read({ entry: failing, namesSecret: false })).toEqual({
      kind: "unavailable",
      error: "missing",
    });
  });

  it("says a removal is running over anything the provider reports", () => {
    expect(read({ removing: true, checking: true })).toEqual({ kind: "removing" });
  });
});
