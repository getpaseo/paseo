import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";
import { describe, expect, it } from "vitest";
import {
  createProviderSettingsWriter,
  shownFields,
  type StoredSettings,
} from "./instance-settings";

const fields: ProviderConfigField[] = [
  {
    type: "select",
    key: "mode",
    label: "Mode",
    default: "account",
    options: [
      { value: "account", label: "Account" },
      { value: "key", label: "Key" },
      { value: "proxy", label: "Proxy" },
    ],
  },
  { type: "text", key: "url", label: "URL", visibleWhen: { key: "mode", equals: "key" } },
  {
    type: "secret",
    key: "token",
    label: "Token",
    visibleWhen: { key: "mode", equals: ["key", "proxy"] },
  },
  { type: "toggle", key: "share", label: "Share" },
];

const keys = (values: Record<string, string>) =>
  shownFields(fields, values).map((field) => field.key);

describe("shownFields", () => {
  it("judges an unset field by its default", () => {
    expect(keys({})).toEqual(["mode", "share"]);
  });

  it("shows a field whose single value matches", () => {
    expect(keys({ mode: "key" })).toEqual(["mode", "url", "token", "share"]);
  });

  it("shows a field when any listed value matches", () => {
    expect(keys({ mode: "proxy" })).toEqual(["mode", "token", "share"]);
  });

  it("skips a field type this app does not know", () => {
    const future = { type: "color", key: "tint", label: "Tint" } as unknown as ProviderConfigField;

    expect(shownFields([future, ...fields], {}).map((field) => field.key)).toEqual([
      "mode",
      "share",
    ]);
  });
});

describe("createProviderSettingsWriter", () => {
  it("keeps both of two values saved at once", async () => {
    let stored: StoredSettings = { share: true };
    const writer = createProviderSettingsWriter({
      providerId: "claude-work",
      readStored: () => stored,
      patchConfig: async (patch) => {
        await Promise.resolve();
        stored = patch.providers?.["claude-work"]?.instanceSettings ?? {};
      },
      setSecrets: async () => ({ error: null }),
    });

    await Promise.all([writer.saveValue("mode", "key"), writer.saveValue("url", "https://a.test")]);

    expect(stored).toEqual({ share: true, mode: "key", url: "https://a.test" });
  });

  it("unsets a value without touching the others", async () => {
    let stored: StoredSettings = { mode: "key", url: "https://a.test" };
    const writer = createProviderSettingsWriter({
      providerId: "claude-work",
      readStored: () => stored,
      patchConfig: async (patch) => {
        stored = patch.providers?.["claude-work"]?.instanceSettings ?? {};
      },
      setSecrets: async () => ({ error: null }),
    });

    await writer.saveValue("url", undefined);

    expect(stored).toEqual({ mode: "key" });
  });
});
