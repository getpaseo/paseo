import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  ProviderInstanceSecretsSetRequestMessageSchema,
  ProviderInstanceSecretsSetResponseMessageSchema,
  ProviderSnapshotEntrySchema,
  SessionInboundMessageSchema,
} from "./messages.js";
import { ProviderOverrideSchema, ProviderOverridesSchema } from "./provider-config.js";
import { compactProviderSnapshot, expandProviderSnapshot } from "./provider-snapshot-codec.js";
import { safeParseSkippingUnknownVariants } from "./validation/unknown-variants.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

const instanceSettings = {
  fields: [
    { type: "select", key: "authMode", label: "Sign-in", options: [{ value: "a", label: "A" }] },
    {
      type: "text",
      key: "baseUrl",
      label: "Base URL",
      visibleWhen: { key: "authMode", equals: "b" },
    },
    { type: "secret", key: "apiKey", label: "API key", required: true },
    { type: "toggle", key: "share", label: "Share", default: false },
  ],
  values: { authMode: "a", share: false },
  secretStatus: { apiKey: true },
};

describe("provider instance config", () => {
  test("saves instanceDir and instanceSettings on a provider override", () => {
    const parsed = ProviderOverridesSchema.parse({
      "claude-work": {
        extends: "claude",
        label: "Claude (Work)",
        instanceDir: true,
        instanceSettings: { authMode: "subscription", nested: { list: [1, "x", null] } },
      },
    });

    expect(parsed["claude-work"]).toMatchObject({
      instanceDir: true,
      instanceSettings: { authMode: "subscription", nested: { list: [1, "x", null] } },
    });
  });

  test("leaves both fields absent on existing entries", () => {
    const parsed = ProviderOverrideSchema.parse({ extends: "claude", label: "Claude" });
    expect(parsed).not.toHaveProperty("instanceDir");
    expect(parsed).not.toHaveProperty("instanceSettings");
  });

  test("instanceDir can only be switched on", () => {
    expect(ProviderOverrideSchema.safeParse({ instanceDir: false }).success).toBe(false);
  });
});

describe("provider snapshot instanceSettings", () => {
  const entry = { provider: "claude-work", status: "ready", label: "Claude (Work)" };

  test("carries field descriptors, non-secret values and secret presence", () => {
    expect(ProviderSnapshotEntrySchema.parse({ ...entry, instanceSettings })).toMatchObject({
      instanceSettings,
    });
  });

  test("is absent when the provider has no instance settings", () => {
    expect(ProviderSnapshotEntrySchema.parse(entry)).not.toHaveProperty("instanceSettings");
  });

  test("survives the compact snapshot codec unchanged", () => {
    const parsed = ProviderSnapshotEntrySchema.parse({ ...entry, instanceSettings });
    const roundTripped = expandProviderSnapshot(compactProviderSnapshot([parsed]));
    expect(roundTripped).toEqual([parsed]);
  });

  test("an older client without instanceSettings ignores it", () => {
    const LegacyEntry = z.object({ provider: z.string(), status: z.string() });
    expect(LegacyEntry.parse({ ...entry, instanceSettings })).toEqual({
      provider: "claude-work",
      status: "ready",
    });
  });

  test("a field type this reader does not know is skipped, not fatal", () => {
    const result = safeParseSkippingUnknownVariants(ProviderSnapshotEntrySchema, {
      ...entry,
      instanceSettings: {
        ...instanceSettings,
        fields: [...instanceSettings.fields, { type: "color", key: "tint", label: "Tint" }],
      },
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.instanceSettings?.fields).toHaveLength(instanceSettings.fields.length);
    }
  });
});

describe("provider.instance.secrets.set", () => {
  test("request sets a secret with a string and clears one with null", () => {
    const parsed = SessionInboundMessageSchema.parse({
      type: "provider.instance.secrets.set.request",
      provider: "claude-work",
      secrets: { apiKey: "sk-1", oldKey: null },
      requestId: "req-1",
    });

    expect(parsed).toEqual({
      type: "provider.instance.secrets.set.request",
      provider: "claude-work",
      secrets: { apiKey: "sk-1", oldKey: null },
      requestId: "req-1",
    });
    expect(
      ProviderInstanceSecretsSetRequestMessageSchema.safeParse({
        type: "provider.instance.secrets.set.request",
        provider: "claude-work",
        secrets: { apiKey: 1 },
        requestId: "req-1",
      }).success,
    ).toBe(false);
  });

  test("response reports which secrets are set and never carries a value", () => {
    const message = {
      type: "provider.instance.secrets.set.response",
      payload: {
        provider: "claude-work",
        secretStatus: { apiKey: true, oldKey: false },
        error: null,
        requestId: "req-1",
      },
    };

    expect(ProviderInstanceSecretsSetResponseMessageSchema.parse(message)).toEqual(message);
    const wire = validateWSOutboundMessage({ type: "session", message });
    expect(wire.success).toBe(true);
    expect(
      ProviderInstanceSecretsSetResponseMessageSchema.safeParse({
        ...message,
        payload: { ...message.payload, secretStatus: { apiKey: "sk-1" } },
      }).success,
    ).toBe(false);
  });

  test("response reports a failure without a status", () => {
    const message = {
      type: "provider.instance.secrets.set.response",
      payload: { provider: "claude-work", secretStatus: null, error: "boom", requestId: "req-1" },
    };
    expect(ProviderInstanceSecretsSetResponseMessageSchema.parse(message)).toEqual(message);
  });
});
