import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { loadConfig, resolveConfigFromPersisted, resolveRelayLaunchSources } from "./config.js";

const roots: string[] = [];

async function createPaseoHome(config: unknown): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-config-relay-"));
  roots.push(root);
  const paseoHome = path.join(root, ".paseo");
  await mkdir(paseoHome, { recursive: true });
  await writeFile(path.join(paseoHome, "config.json"), JSON.stringify(config, null, 2));
  return paseoHome;
}

describe("daemon relay config", () => {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  test("preserves implicit relay-on for a legacy config without enabled", async () => {
    const home = await createPaseoHome({ version: 1, daemon: { relay: {} } });
    expect(loadConfig(home, { env: {} }).relayEnabled).toBe(true);
  });

  test("keeps explicit persisted relay state without a launch lock", async () => {
    const home = await createPaseoHome({
      version: 1,
      daemon: { relay: { enabled: false } },
    });
    const config = loadConfig(home, { env: {} });
    expect(config.relayEnabled).toBe(false);
    expect(resolveRelayLaunchSources({})).toEqual({});
  });

  test("removing enabled from a modern config keeps relay disabled", async () => {
    const home = await createPaseoHome({
      version: 1,
      daemon: { relay: { enabled: false } },
    });
    const startup = loadConfig(home, { env: {} });
    const reloaded = resolveConfigFromPersisted(
      home,
      { version: 1, daemon: { relay: {} } },
      {
        env: startup.configReload?.env,
        relayEnabledFallback: startup.configReload?.relayEnabledFallback,
      },
    );

    expect(reloaded.relayEnabled).toBe(false);
  });

  test("legacy configs retain relay-on compatibility when enabled remains absent", async () => {
    const home = await createPaseoHome({ version: 1, daemon: { relay: {} } });
    const startup = loadConfig(home, { env: {} });
    const reloaded = resolveConfigFromPersisted(
      home,
      { version: 1, daemon: { relay: {} } },
      {
        env: startup.configReload?.env,
        relayEnabledFallback: startup.configReload?.relayEnabledFallback,
      },
    );

    expect(reloaded.relayEnabled).toBe(true);
  });

  test("names the environment variable behind a relay override", async () => {
    const home = await createPaseoHome({
      version: 1,
      daemon: { relay: { enabled: false } },
    });
    const config = loadConfig(home, { env: { PASEO_RELAY_ENABLED: "true" } });
    expect(config.relayEnabled).toBe(true);
    expect(resolveRelayLaunchSources({ PASEO_RELAY_ENABLED: "true" })).toEqual({
      enabled: "PASEO_RELAY_ENABLED",
    });
  });

  test.each(["", "treu"])(
    "ignores invalid relay override %j without locking config",
    async (value) => {
      const home = await createPaseoHome({
        version: 1,
        daemon: { relay: { enabled: false } },
      });
      const config = loadConfig(home, { env: { PASEO_RELAY_ENABLED: value } });
      expect(config.relayEnabled).toBe(false);
      expect(resolveRelayLaunchSources({ PASEO_RELAY_ENABLED: value })).toEqual({});
    },
  );

  test("a command line flag is named ahead of the environment variable it overrides", () => {
    const env = { PASEO_RELAY_ENABLED: "true", PASEO_RELAY_USE_TLS: "false" };
    expect(resolveRelayLaunchSources(env, { relayEnabled: false, relayUseTls: true })).toEqual({
      enabled: "--no-relay",
      useTls: "--relay-use-tls",
    });
    expect(resolveRelayLaunchSources({}, { relayEnabled: true })).toEqual({ enabled: "--relay" });
  });

  test("names every relay address override", () => {
    expect(
      resolveRelayLaunchSources({
        PASEO_RELAY_ENDPOINT: "relay.example.com",
        PASEO_RELAY_USE_TLS: "true",
        PASEO_RELAY_PUBLIC_ENDPOINT: "public.example.com",
        PASEO_RELAY_PUBLIC_USE_TLS: "true",
      }),
    ).toEqual({
      endpoint: "PASEO_RELAY_ENDPOINT",
      useTls: "PASEO_RELAY_USE_TLS",
      publicEndpoint: "PASEO_RELAY_PUBLIC_ENDPOINT",
      publicUseTls: "PASEO_RELAY_PUBLIC_USE_TLS",
    });
  });

  test.each([
    ["relay.example.com:443", { relayEndpoint: "relay.example.com:443", relayUseTls: true }],
    ["relay.example.com", { relayEndpoint: "relay.example.com:443", relayUseTls: true }],
    [
      "wss://relay.example.com:8443/ws",
      { relayEndpoint: "relay.example.com:8443", relayUseTls: true },
    ],
    ["ws://relay.example.com", { relayEndpoint: "relay.example.com:80", relayUseTls: false }],
    ["192.168.1.20:8080", { relayEndpoint: "192.168.1.20:8080", relayUseTls: false }],
  ])("infers TLS for %j from config.json and from the environment", async (endpoint, expected) => {
    const saved = await createPaseoHome({ version: 1, daemon: { relay: { endpoint } } });
    expect(loadConfig(saved, { env: {} })).toMatchObject(expected);

    const empty = await createPaseoHome({ version: 1 });
    expect(loadConfig(empty, { env: { PASEO_RELAY_ENDPOINT: endpoint } })).toMatchObject(expected);
  });

  test("a saved useTls: false keeps port 443 without TLS", async () => {
    const home = await createPaseoHome({
      version: 1,
      daemon: { relay: { endpoint: "relay.example.com:443", useTls: false } },
    });
    expect(loadConfig(home, { env: {} }).relayUseTls).toBe(false);
  });

  test("rejects an unusable relay address from the environment by name", async () => {
    const home = await createPaseoHome({ version: 1 });
    expect(() =>
      loadConfig(home, { env: { PASEO_RELAY_ENDPOINT: "relay.example.com:99999" } }),
    ).toThrow(
      'Invalid PASEO_RELAY_ENDPOINT value "relay.example.com:99999". Port must be between 1 and 65535.',
    );
  });

  test("loads relay TLS from env, persisted config, and hosted relay fallback", async () => {
    const persistedHome = await createPaseoHome({
      version: 1,
      daemon: {
        relay: {
          endpoint: "relay.example.com:443",
          useTls: true,
        },
      },
    });
    expect(loadConfig(persistedHome, { env: {} }).relayUseTls).toBe(true);

    const envHome = await createPaseoHome({
      version: 1,
      daemon: {
        relay: {
          endpoint: "relay.example.com:443",
          useTls: false,
        },
      },
    });
    expect(loadConfig(envHome, { env: { PASEO_RELAY_USE_TLS: "true" } }).relayUseTls).toBe(true);

    const hostedHome = await createPaseoHome({
      version: 1,
      daemon: { relay: {} },
    });
    expect(loadConfig(hostedHome, { env: {} }).relayUseTls).toBe(true);
  });

  test.each([
    ["true", true],
    ["TRUE", true],
    [" 1 ", true],
    ["Yes", true],
    ["false", false],
    ["FALSE", false],
    ["0", false],
    [" no ", false],
  ])("accepts %j for PASEO_RELAY_USE_TLS", async (value, expected) => {
    const home = await createPaseoHome({ version: 1, daemon: { relay: { useTls: !expected } } });
    expect(loadConfig(home, { env: { PASEO_RELAY_USE_TLS: value } }).relayUseTls).toBe(expected);
  });

  test.each([
    ["true", true],
    ["NO", false],
  ])("accepts %j for PASEO_RELAY_PUBLIC_USE_TLS", async (value, expected) => {
    const home = await createPaseoHome({
      version: 1,
      daemon: { relay: { publicUseTls: !expected } },
    });
    expect(loadConfig(home, { env: { PASEO_RELAY_PUBLIC_USE_TLS: value } }).relayPublicUseTls).toBe(
      expected,
    );
  });

  test.each(["", "   "])("treats %j as unset and inherits persisted config", async (value) => {
    const home = await createPaseoHome({
      version: 1,
      daemon: { relay: { useTls: true, publicUseTls: true } },
    });
    const config = loadConfig(home, {
      env: { PASEO_RELAY_USE_TLS: value, PASEO_RELAY_PUBLIC_USE_TLS: value },
    });
    expect(config.relayUseTls).toBe(true);
    expect(config.relayPublicUseTls).toBe(true);
  });

  test("rejects an unrecognized PASEO_RELAY_USE_TLS instead of disabling TLS", async () => {
    const home = await createPaseoHome({ version: 1, daemon: { relay: { useTls: true } } });
    expect(() => loadConfig(home, { env: { PASEO_RELAY_USE_TLS: "ture" } })).toThrow(
      expect.objectContaining({ variable: "PASEO_RELAY_USE_TLS", reason: "invalid_boolean" }),
    );
  });

  test("rejects an unrecognized PASEO_RELAY_PUBLIC_USE_TLS instead of disabling TLS", async () => {
    const home = await createPaseoHome({ version: 1, daemon: { relay: { useTls: true } } });
    expect(() => loadConfig(home, { env: { PASEO_RELAY_PUBLIC_USE_TLS: "ture" } })).toThrow(
      expect.objectContaining({
        variable: "PASEO_RELAY_PUBLIC_USE_TLS",
        reason: "invalid_boolean",
      }),
    );
  });

  test("relayPublicUseTls falls back to relayUseTls when unset", async () => {
    const home = await createPaseoHome({ version: 1, daemon: { relay: {} } });
    // Default: both true (hosted relay)
    expect(loadConfig(home, { env: {} }).relayPublicUseTls).toBe(true);
  });

  test("PASEO_RELAY_PUBLIC_USE_TLS overrides relayUseTls for public side", async () => {
    const home = await createPaseoHome({ version: 1, daemon: { relay: {} } });
    const config = loadConfig(home, {
      env: { PASEO_RELAY_USE_TLS: "false", PASEO_RELAY_PUBLIC_USE_TLS: "true" },
    });
    expect(config.relayUseTls).toBe(false);
    expect(config.relayPublicUseTls).toBe(true);
  });

  test("relayPublicUseTls falls back to relayUseTls when only PASEO_RELAY_USE_TLS is set", async () => {
    const home = await createPaseoHome({ version: 1, daemon: { relay: {} } });
    const config = loadConfig(home, { env: { PASEO_RELAY_USE_TLS: "false" } });
    expect(config.relayUseTls).toBe(false);
    expect(config.relayPublicUseTls).toBe(false);
  });

  test("persisted publicUseTls overrides relayUseTls fallback", async () => {
    const home = await createPaseoHome({
      version: 1,
      daemon: { relay: { useTls: false, publicUseTls: true } },
    });
    const config = loadConfig(home, { env: {} });
    expect(config.relayUseTls).toBe(false);
    expect(config.relayPublicUseTls).toBe(true);
  });

  test("defaults requireProtectedSecurity to true when omitted and honors explicit false opt-out", async () => {
    const omittedHome = await createPaseoHome({ version: 1 });
    expect(loadConfig(omittedHome, { env: {} }).relayRequireProtectedSecurity).toBe(true);

    const emptyRelayHome = await createPaseoHome({ version: 1, daemon: { relay: {} } });
    expect(loadConfig(emptyRelayHome, { env: {} }).relayRequireProtectedSecurity).toBe(true);

    const optOutHome = await createPaseoHome({
      version: 1,
      daemon: { relay: { requireProtectedSecurity: false } },
    });
    expect(loadConfig(optOutHome, { env: {} }).relayRequireProtectedSecurity).toBe(false);

    const explicitTrueHome = await createPaseoHome({
      version: 1,
      daemon: { relay: { requireProtectedSecurity: true } },
    });
    expect(loadConfig(explicitTrueHome, { env: {} }).relayRequireProtectedSecurity).toBe(true);
  });

  test("reloading config returns requireProtectedSecurity to true when removed", async () => {
    const home = await createPaseoHome({
      version: 1,
      daemon: { relay: { requireProtectedSecurity: false } },
    });
    const startup = loadConfig(home, { env: {} });
    expect(startup.relayRequireProtectedSecurity).toBe(false);

    const reloaded = resolveConfigFromPersisted(
      home,
      { version: 1, daemon: { relay: {} } },
      {
        env: startup.configReload?.env,
        relayEnabledFallback: startup.configReload?.relayEnabledFallback,
      },
    );
    expect(reloaded.relayRequireProtectedSecurity).toBe(true);
  });
});

describe("deprecated daemon serviceProxy config", () => {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  test("parses legacy daemon.serviceProxy without crashing and emits a deprecation warning", async () => {
    const home = await createPaseoHome({
      version: 1,
      daemon: {
        serviceProxy: {
          enabled: true,
          listen: "127.0.0.1:9999",
          publicBaseUrl: "https://persisted.example.com",
        },
      },
    });

    const config = loadConfig(home, { env: {} });

    expect(config.deprecatedConfigWarnings).toEqual([
      "`daemon.serviceProxy` was removed in favor of tunnel providers and is now ignored.",
    ]);
  });

  test("ignores legacy PASEO_SERVICE_PROXY_* env vars and records a deprecation warning", async () => {
    const home = await createPaseoHome({ version: 1 });

    const config = loadConfig(home, {
      env: {
        PASEO_SERVICE_PROXY_ENABLED: "false",
        PASEO_SERVICE_PROXY_PUBLIC_BASE_URL: "not-even-a-url",
      },
    });

    expect(config.deprecatedConfigWarnings).toEqual([
      "PASEO_SERVICE_PROXY_ENABLED, PASEO_SERVICE_PROXY_PUBLIC_BASE_URL were removed in favor of tunnel providers and are now ignored.",
    ]);
  });

  test("emits no deprecation warnings when serviceProxy config and env vars are absent", async () => {
    const home = await createPaseoHome({ version: 1 });

    expect(loadConfig(home, { env: {} }).deprecatedConfigWarnings).toEqual([]);
  });
});

describe("daemon trusted proxy config", () => {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  test("trusts loopback proxies by default", async () => {
    const home = await createPaseoHome({ version: 1 });

    expect(loadConfig(home, { env: {} }).trustedProxies).toEqual(["loopback"]);
  });

  test("loads trusted proxies from persisted config", async () => {
    const home = await createPaseoHome({
      version: 1,
      daemon: {
        trustedProxies: ["loopback", "10.0.0.0/8"],
      },
    });

    expect(loadConfig(home, { env: {} }).trustedProxies).toEqual(["loopback", "10.0.0.0/8"]);
  });

  test("PASEO_TRUSTED_PROXIES overrides persisted config", async () => {
    const home = await createPaseoHome({
      version: 1,
      daemon: {
        trustedProxies: ["loopback"],
      },
    });

    const config = loadConfig(home, {
      env: { PASEO_TRUSTED_PROXIES: "loopback,172.16.0.0/12" },
    });

    expect(config.trustedProxies).toEqual(["loopback", "172.16.0.0/12"]);
  });

  test("PASEO_TRUSTED_PROXIES supports explicit trust-all and trust-none modes", async () => {
    const trustAllHome = await createPaseoHome({ version: 1 });
    expect(
      loadConfig(trustAllHome, { env: { PASEO_TRUSTED_PROXIES: "true" } }).trustedProxies,
    ).toBe(true);

    const trustNoneHome = await createPaseoHome({ version: 1 });
    expect(
      loadConfig(trustNoneHome, { env: { PASEO_TRUSTED_PROXIES: "false" } }).trustedProxies,
    ).toEqual([]);
  });
});

describe("daemon worktree root config", () => {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  test("resolves relative worktrees.root against PASEO_HOME", async () => {
    const home = await createPaseoHome({
      version: 1,
      worktrees: { root: "custom-worktrees" },
    });

    expect(loadConfig(home, { env: {} }).worktreesRoot).toBe(path.join(home, "custom-worktrees"));
  });

  test("keeps absolute worktrees.root absolute", async () => {
    const home = await createPaseoHome({
      version: 1,
      worktrees: { root: path.join(os.tmpdir(), "paseo-custom-worktrees") },
    });

    expect(loadConfig(home, { env: {} }).worktreesRoot).toBe(
      path.join(os.tmpdir(), "paseo-custom-worktrees"),
    );
  });
});
