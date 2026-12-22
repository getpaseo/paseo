import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { createProviderSettingsWriter, readMissingSecret } from "./instance-settings";

type Stored = Record<string, string | boolean>;

/** A host that answers each config patch only when told to. */
function hostWith(stored: Stored) {
  const queryClient = new QueryClient();
  const key = daemonConfigQueryKey("host");
  const config = (instanceSettings: unknown) =>
    ({ providers: { "claude-work": { instanceSettings } } }) as unknown as MutableDaemonConfig;
  queryClient.setQueryData(key, config(stored));
  const sent: unknown[] = [];
  const answers: (() => void)[] = [];
  const secrets: unknown[] = [];
  const client = {
    patchDaemonConfig: (patch: MutableDaemonConfigPatch) =>
      new Promise<{ requestId: string; config: MutableDaemonConfig }>((resolve) => {
        const next = patch.providers?.["claude-work"]?.instanceSettings;
        sent.push(next);
        answers.push(() => resolve({ requestId: "patch", config: config(next) }));
      }),
    setProviderInstanceSecrets: async (provider: string, updates: unknown) => {
      secrets.push([provider, updates]);
      return { requestId: "secrets", provider, secretStatus: {}, error: null };
    },
  };
  const writer = () =>
    createProviderSettingsWriter({
      serverId: "host",
      providerId: "claude-work",
      queryClient,
      client,
      unavailableMessage: "Host disconnected",
    });
  return { queryClient, key, sent, answers, secrets, writer };
}

describe("createProviderSettingsWriter", () => {
  it("keeps the other stored values when a write follows one a closed form still has pending", async () => {
    const host = hostWith({ authMode: "api_key" });

    const first = host.writer().saveValue("baseUrl", "https://llm.example.test");
    const second = host.writer().saveValue("share", true);
    await expect.poll(() => host.sent.length).toBe(1);
    host.answers[0]?.();
    await first;
    await expect.poll(() => host.sent.length).toBe(2);
    host.answers[1]?.();
    await second;

    expect(host.sent[1]).toEqual({
      authMode: "api_key",
      baseUrl: "https://llm.example.test",
      share: true,
    });
  });

  it("unsets a value", async () => {
    const host = hostWith({ authMode: "api_key", baseUrl: "https://llm.example.test" });

    const write = host.writer().saveValue("baseUrl", undefined);
    await expect.poll(() => host.sent.length).toBe(1);
    host.answers[0]?.();
    await write;

    expect(host.sent).toEqual([{ authMode: "api_key" }]);
  });

  it("writes nothing while the host's config has not loaded", async () => {
    const host = hostWith({ authMode: "api_key" });
    host.queryClient.removeQueries({ queryKey: host.key });

    await expect(host.writer().saveValue("share", true)).rejects.toThrow("Host disconnected");

    expect(host.sent).toEqual([]);
  });

  it("sends a secret to the secret store and nothing to config", async () => {
    const host = hostWith({});

    await host.writer().saveSecret("apiKey", "sk-test");

    expect(host.secrets).toEqual([["claude-work", { apiKey: "sk-test" }]]);
    expect(host.sent).toEqual([]);
  });
});

describe("readMissingSecret", () => {
  const settings = (values: Record<string, string>, stored: boolean) => ({
    fields: [
      {
        type: "select" as const,
        key: "mode",
        label: "Sign-in",
        default: "account",
        options: [],
      },
      {
        type: "secret" as const,
        key: "apiKey",
        label: "API key",
        required: true,
        visibleWhen: { key: "mode", equals: "key" },
      },
    ],
    values,
    secretStatus: { apiKey: stored },
  });

  it("names a required secret only while its field is shown and unset", () => {
    expect(readMissingSecret(settings({ mode: "key" }, false))).toBe("API key");
    expect(readMissingSecret(settings({ mode: "key" }, true))).toBeNull();
    expect(readMissingSecret(settings({}, false))).toBeNull();
  });
});
