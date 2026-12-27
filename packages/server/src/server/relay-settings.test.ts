import { describe, expect, test } from "vitest";

import { DEFAULT_RELAY_ENDPOINT } from "@getpaseo/protocol/daemon-endpoints";
import {
  applyRelaySettingsChange,
  assertRelayChangeUnlocked,
  resolveRelayLocks,
  resolveRelayRuntimeConfig,
} from "./relay-settings.js";

const CUSTOM = {
  enabled: true,
  endpoint: "relay.example.test:8443",
  useTls: true,
  publicEndpoint: "public.example.test:443",
  publicUseTls: true,
};

describe("applyRelaySettingsChange", () => {
  test("saves a typed address as host:port with an explicit TLS setting", () => {
    expect(applyRelaySettingsChange({}, { endpoint: "wss://relay.example.test/ws" })).toEqual({
      endpoint: "relay.example.test:443",
      useTls: true,
    });
  });

  test("an explicit TLS setting wins over the typed scheme", () => {
    expect(
      applyRelaySettingsChange({}, { endpoint: "ws://relay.example.test:8443", useTls: true }),
    ).toEqual({ endpoint: "relay.example.test:8443", useTls: true });
  });

  test("a new address keeps the public address", () => {
    expect(applyRelaySettingsChange(CUSTOM, { endpoint: "10.0.0.5:8080" })).toEqual({
      ...CUSTOM,
      endpoint: "10.0.0.5:8080",
      useTls: false,
    });
  });

  test("resetting the address also clears the public address", () => {
    const next = applyRelaySettingsChange(CUSTOM, { endpoint: null });
    expect(next).toEqual({ enabled: true });
    expect(resolveRelayRuntimeConfig(next)).toEqual({
      enabled: true,
      endpoint: DEFAULT_RELAY_ENDPOINT,
      useTls: true,
      publicEndpoint: DEFAULT_RELAY_ENDPOINT,
      publicUseTls: true,
    });
  });

  test("resetting the address keeps a public address sent with it", () => {
    expect(
      applyRelaySettingsChange(CUSTOM, {
        endpoint: null,
        publicEndpoint: "wss://edge.example.test",
      }),
    ).toEqual({ enabled: true, publicEndpoint: "edge.example.test:443", publicUseTls: true });
  });

  test("clearing the public address makes it follow the relay address again", () => {
    const next = applyRelaySettingsChange(CUSTOM, { publicEndpoint: null });
    expect(next).toEqual({ enabled: true, endpoint: CUSTOM.endpoint, useTls: true });
    expect(resolveRelayRuntimeConfig(next)).toMatchObject({
      publicEndpoint: CUSTOM.endpoint,
      publicUseTls: true,
    });
  });

  test.each([true, false])(
    "clearing only the public TLS setting makes it follow the relay's (useTls=%s)",
    (useTls) => {
      const saved = { ...CUSTOM, useTls, publicEndpoint: "public.example.test:8443" };
      const next = applyRelaySettingsChange(saved, { publicUseTls: null });
      expect(next).not.toHaveProperty("publicUseTls");
      expect(resolveRelayRuntimeConfig(next).publicUseTls).toBe(useTls);
    },
  );

  test("a public address that says nothing about TLS is saved without a TLS setting", () => {
    const next = applyRelaySettingsChange(CUSTOM, { publicEndpoint: "edge.example.test:8443" });
    expect(next).toEqual({
      enabled: true,
      endpoint: CUSTOM.endpoint,
      useTls: true,
      publicEndpoint: "edge.example.test:8443",
    });
    expect(resolveRelayRuntimeConfig(next).publicUseTls).toBe(true);
  });

  test.each([{ endpoint: "relay.example.test:0" }, { publicEndpoint: "relay.example.test:0" }])(
    "refuses an unusable address in %j",
    (change) => {
      expect(() => applyRelaySettingsChange(CUSTOM, change)).toThrow(
        expect.objectContaining({
          code: "invalid_input",
          message: "Port must be between 1 and 65535",
        }),
      );
    },
  );

  test("leaves the saved settings it was given untouched", () => {
    const saved = { ...CUSTOM };
    applyRelaySettingsChange(saved, { enabled: false, endpoint: null });
    expect(saved).toEqual(CUSTOM);
  });
});

describe("relay launch locks", () => {
  test("overriding either half of an address locks both", () => {
    const locks = resolveRelayLocks({
      useTls: "PASEO_RELAY_USE_TLS",
      publicEndpoint: "PASEO_RELAY_PUBLIC_ENDPOINT",
      publicUseTls: "PASEO_RELAY_PUBLIC_USE_TLS",
    });

    expect(() => assertRelayChangeUnlocked({ endpoint: null }, locks)).toThrow(
      "The relay address is set by PASEO_RELAY_USE_TLS. Remove it and restart the daemon to change it here.",
    );
    expect(() => assertRelayChangeUnlocked({ publicUseTls: true }, locks)).toThrow(
      "The public relay address is set by PASEO_RELAY_PUBLIC_ENDPOINT.",
    );
    expect(() => assertRelayChangeUnlocked({ enabled: false }, locks)).not.toThrow();
  });

  test("refuses a reset that would clear a locked public address", () => {
    const locks = resolveRelayLocks({ publicUseTls: "PASEO_RELAY_PUBLIC_USE_TLS" });
    expect(() => assertRelayChangeUnlocked({ endpoint: null }, locks)).toThrow(
      "The public relay address is set by PASEO_RELAY_PUBLIC_USE_TLS.",
    );
    expect(() => assertRelayChangeUnlocked({ endpoint: "10.0.0.5:8080" }, locks)).not.toThrow();
  });

  test("refuses turning the relay on or off when a flag set it", () => {
    const locks = resolveRelayLocks({ enabled: "--no-relay" });
    expect(() => assertRelayChangeUnlocked({ enabled: true }, locks)).toThrow(
      expect.objectContaining({
        code: "config_locked_by_launch",
        message: "Relay is set by --no-relay. Remove it and restart the daemon to change it here.",
      }),
    );
  });
});
