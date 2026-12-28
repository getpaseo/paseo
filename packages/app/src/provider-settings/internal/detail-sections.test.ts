import { describe, expect, it } from "vitest";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { ProviderInstallationState } from "@/components/provider-installation-section";
import {
  readDetailPresence,
  readDetailSections,
  readShownInstallation,
  readShownModels,
} from "./detail-sections";

function entry(overrides: Partial<ProviderSnapshotEntry> = {}): ProviderSnapshotEntry {
  return {
    provider: "opencode",
    label: "OpenCode",
    status: "ready",
    enabled: true,
    modes: [],
    models: [],
    ...overrides,
  };
}

const unsupported: ProviderInstallationState = { status: "unsupported" };
const notInstalled: ProviderInstallationState = {
  status: "ready",
  installation: { inspection: { status: "not_installed" }, canUpdate: false },
};

describe("provider detail models", () => {
  it("shows every model for a provider that runs", () => {
    expect(readShownModels(entry(), unsupported)).toBe("all");
  });

  it("keeps every model while the provider is probed again", () => {
    expect(readShownModels(entry({ status: "loading" }), unsupported)).toBe("all");
  });

  it("keeps custom models when the provider fails", () => {
    expect(
      readShownModels(
        entry({ status: "error", error: "opencode exited with code 1" }),
        unsupported,
      ),
    ).toBe("custom");
  });

  it("lists no models when the provider is not installed", () => {
    expect(readShownModels(entry({ status: "unavailable" }), unsupported)).toBeNull();
    expect(
      readShownModels(entry({ status: "error", error: "spawn ENOENT" }), notInstalled),
    ).toBeNull();
  });

  it("lists no models for a disabled provider", () => {
    expect(readShownModels(entry({ enabled: false, status: "error" }), unsupported)).toBeNull();
  });
});

describe("provider detail installation", () => {
  const guide = "https://example.com/install";
  const noContract: ProviderInstallationState = { status: "ready", installation: null };

  it("says Not installed with the install guide when the host reports nothing about it", () => {
    expect(
      readShownInstallation({
        entry: entry({ status: "unavailable" }),
        installation: noContract,
        installGuide: guide,
      }),
    ).toEqual({
      status: "ready",
      installation: { inspection: { status: "not_installed" }, installUrl: guide },
    });
  });

  it("keeps the host's install link over the guide", () => {
    const hosted: ProviderInstallationState = {
      status: "ready",
      installation: {
        inspection: { status: "not_installed" },
        installUrl: "https://host.example/install",
        canUpdate: false,
      },
    };
    expect(
      readShownInstallation({
        entry: entry({ status: "unavailable" }),
        installation: hosted,
        installGuide: guide,
      }),
    ).toEqual(hosted);
  });

  it("gives the host's Not installed the guide when the host has no link", () => {
    expect(
      readShownInstallation({
        entry: entry({ status: "unavailable" }),
        installation: notInstalled,
        installGuide: guide,
      }),
    ).toEqual({
      status: "ready",
      installation: {
        inspection: { status: "not_installed" },
        canUpdate: false,
        installUrl: guide,
      },
    });
  });

  it("adds nothing for an installed or disabled provider", () => {
    expect(
      readShownInstallation({ entry: entry(), installation: noContract, installGuide: guide }),
    ).toEqual(noContract);
    expect(
      readShownInstallation({
        entry: entry({ enabled: false, status: "unavailable" }),
        installation: noContract,
        installGuide: guide,
      }),
    ).toEqual(noContract);
  });

  it("says nothing it cannot back with a guide", () => {
    expect(
      readShownInstallation({
        entry: entry({ status: "unavailable" }),
        installation: noContract,
        installGuide: null,
      }),
    ).toEqual(noContract);
  });

  it("says Not installed with the guide on a host that cannot report installations", () => {
    expect(
      readShownInstallation({
        entry: entry({ status: "unavailable" }),
        installation: unsupported,
        installGuide: guide,
      }),
    ).toEqual({
      status: "ready",
      installation: { inspection: { status: "not_installed" }, installUrl: guide },
    });
    // Without a guide, or for a provider the host runs, there is nothing to show.
    expect(
      readShownInstallation({
        entry: entry({ status: "unavailable" }),
        installation: unsupported,
        installGuide: null,
      }),
    ).toEqual(unsupported);
    expect(
      readShownInstallation({ entry: entry(), installation: unsupported, installGuide: guide }),
    ).toEqual(unsupported);
  });

  it("waits while the host is still checking", () => {
    const checking: ProviderInstallationState = { status: "loading" };
    expect(
      readShownInstallation({
        entry: entry({ status: "unavailable" }),
        installation: checking,
        installGuide: guide,
      }),
    ).toEqual(checking);
  });
});

describe("provider detail sections and a required secret", () => {
  const needingKey = (stored: boolean) =>
    entry({
      status: stored ? "ready" : "error",
      instanceSettings: {
        fields: [{ type: "secret", key: "apiKey", label: "API key", required: true }],
        values: {},
        secretStatus: { apiKey: stored },
      },
    });
  const installed: ProviderInstallationState = {
    status: "ready",
    installation: { inspection: { status: "installed", version: "1.0.0" }, canUpdate: true },
  };
  const installation = {
    state: installed,
    updates: { status: "ready", updateCheck: { status: "current" } },
    beforeAsking: { state: { status: "loading" }, updates: { status: "hidden" } },
  } as const;
  const read = (reported: ProviderSnapshotEntry, missingSecret: string | null) =>
    readDetailSections({ entry: reported, missingSecret, installation, installGuide: null });

  it("shows what the host reports while the page and the host agree", () => {
    expect(read(needingKey(true), null)).toEqual({
      installation: installed,
      updates: installation.updates,
      models: "all",
      checkedIn: "models",
    });
  });

  it("drops Installation and the reported models once the page lacks the secret", () => {
    expect(read(needingKey(true), "API key")).toEqual({
      installation: unsupported,
      updates: { status: "hidden" },
      models: "custom",
      checkedIn: "status",
    });
  });

  it("holds Installation's place while the host still waits for the secret", () => {
    expect(read(needingKey(false), null)).toEqual({
      installation: { status: "loading" },
      updates: { status: "hidden" },
      models: "custom",
      checkedIn: "status",
    });
  });
});

describe("provider detail presence", () => {
  const loaded = [entry(), entry({ provider: "codex", label: "Codex" })];

  it("finds the provider among the host's providers", () => {
    expect(
      readDetailPresence({
        provider: "codex",
        connected: true,
        entries: loaded,
        error: null,
        removing: null,
      }),
    ).toEqual({ kind: "found", entry: loaded[1] });
  });

  it("is loading until the host's providers arrive", () => {
    expect(
      readDetailPresence({
        provider: "codex",
        connected: true,
        entries: undefined,
        error: null,
        removing: null,
      }),
    ).toEqual({ kind: "loading" });
  });

  it("says the provider is missing once the host's providers have arrived without it", () => {
    expect(
      readDetailPresence({
        provider: "gone",
        connected: true,
        entries: loaded,
        error: null,
        removing: null,
      }),
    ).toEqual({ kind: "missing" });
  });

  it("keeps showing a provider this page is removing once it leaves the list", () => {
    const gone = entry({ provider: "gone", label: "Gone" });
    expect(
      readDetailPresence({
        provider: "gone",
        connected: true,
        entries: loaded,
        error: null,
        removing: gone,
      }),
    ).toEqual({ kind: "found", entry: gone });
  });

  it("says the host is offline rather than loading forever", () => {
    expect(
      readDetailPresence({
        provider: "codex",
        connected: false,
        entries: undefined,
        error: null,
        removing: null,
      }),
    ).toEqual({ kind: "offline" });
  });

  it("shows why the host's providers could not be read", () => {
    expect(
      readDetailPresence({
        provider: "codex",
        connected: true,
        entries: undefined,
        error: "Request timed out",
        removing: null,
      }),
    ).toEqual({ kind: "failed", message: "Request timed out" });
  });
});
