import { describe, expect, it } from "vitest";
import { providersSnapshotQueryKey } from "@/data/providers-snapshot";
import {
  pendingSecretStatus,
  readMissingSecret,
  readSettingValues,
  secretWritesKey,
} from "./instance-settings";
import { hostWith } from "./settings-host";

it("reads only declared non-secret values from accepted config", () => {
  expect(
    readSettingValues(
      [
        { type: "secret", key: "token", label: "Token" },
        { type: "text", key: "token", label: "Duplicate declaration" },
        { type: "toggle", key: "enabled", label: "Enabled" },
        { type: "text", key: "url", label: "URL" },
      ],
      hostWith({}).config({ token: "hidden", enabled: false, other: "undeclared" }),
      "claude-work",
    ),
  ).toStrictEqual({ enabled: false });
});

describe("createProviderSettingsWriter", () => {
  it("keeps the other stored values when a write follows one a closed form still has pending", async () => {
    const host = hostWith({ credentialSource: "api_key" });

    const first = host.writer().saveValues([{ key: "baseUrl", value: "https://llm.example.test" }]);
    const second = host.writer().saveValues([{ key: "share", value: true }]);
    await expect.poll(() => host.sent.length).toBe(1);
    host.answers[0]?.();
    await first;
    await expect.poll(() => host.sent.length).toBe(2);
    host.answers[1]?.();
    await second;

    expect(host.sent[1]).toEqual({
      credentialSource: "api_key",
      baseUrl: "https://llm.example.test",
      share: true,
    });
  });

  it("asks the host for usage again once a write lands, because a setting can change it", async () => {
    const host = hostWith({ autoRefreshUsage: false });
    const reports = ["usage", "host", "reports"];
    const elsewhere = ["usage", "other-host", "reports"];
    host.queryClient.setQueryData(reports, []);
    host.queryClient.setQueryData(elsewhere, []);
    const isStale = (key: string[]) => host.queryClient.getQueryState(key)?.isInvalidated;

    const write = host.writer().saveValues([{ key: "autoRefreshUsage", value: true }]);
    await expect.poll(() => host.sent.length).toBe(1);
    expect(isStale(reports)).toBe(false);
    host.answers[0]?.();
    await write;

    expect(isStale(reports)).toBe(true);
    expect(isStale(elsewhere)).toBe(false);
  });

  it("unsets a value", async () => {
    const host = hostWith({ credentialSource: "api_key", baseUrl: "https://llm.example.test" });

    const write = host.writer().saveValues([{ key: "baseUrl", value: undefined }]);
    await expect.poll(() => host.sent.length).toBe(1);
    host.answers[0]?.();
    await write;

    expect(host.sent).toEqual([{ credentialSource: "api_key" }]);
  });

  it("writes nothing while the host's config has not loaded", async () => {
    const host = hostWith({ credentialSource: "api_key" });
    host.queryClient.removeQueries({ queryKey: host.key });

    await expect(host.writer().saveValues([{ key: "share", value: true }])).rejects.toThrow(
      "Host disconnected",
    );

    expect(host.sent).toEqual([]);
  });

  it("sends secrets to the secret store and nothing to config", async () => {
    const host = hostWith({});

    const write = host.writer().saveSecrets([{ key: "apiKey", value: "sk-test" }]);
    await expect.poll(() => host.snapshots.length).toBe(1);
    host.snapshots[0]?.("after");
    await write;

    expect(host.secrets).toEqual([["claude-work", { apiKey: "sk-test" }]]);
    expect(host.sent).toEqual([]);
  });
});

describe("a secret write", () => {
  // The host pushes only a hash, which reaches the app after its body has been downloaded, so
  // nothing is in flight when the write is answered. The write has to ask.
  it("resolves once the app holds a snapshot asked for after the host's answer", async () => {
    const host = hostWith({});
    let written = false;

    const write = host
      .writer()
      .saveSecrets([{ key: "apiKey", value: "sk-test" }])
      .then(() => (written = true));
    await expect.poll(() => host.snapshots.length).toBe(1);
    expect(written).toBe(false);
    host.snapshots[0]?.("after the write");
    await write;

    expect(host.queryClient.getQueryData(providersSnapshotQueryKey("host"))).toMatchObject({
      generatedAt: "after the write",
    });
  });
});

describe("secrets on their way to the host", () => {
  it("counts a secret as stored or cleared until its write lands, keeping the value out", async () => {
    const host = hostWith({});
    const release = host.holdSecretReplies();
    const shown = () =>
      pendingSecretStatus(host.queryClient, "host", "claude-work", { token: true });

    const batch = host.writer().saveSecrets([
      { key: "apiKey", value: "sk-test" },
      { key: "token", value: null },
    ]);

    expect(shown()).toEqual({ apiKey: true, token: false });
    const writes = host.queryClient
      .getMutationCache()
      .findAll({ mutationKey: secretWritesKey("host", "claude-work") });
    expect(writes.map((write) => write.state.variables)).toEqual([
      [
        { key: "apiKey", stored: true },
        { key: "token", stored: false },
      ],
    ]);

    release();
    await expect.poll(() => host.snapshots.length).toBe(1);
    for (const answer of host.snapshots) answer("after");
    await batch;
    expect(shown()).toEqual({ token: true });
  });

  // The write's function holds the typed value, so the cache must let go of the write itself.
  it.each([
    { outcome: "lands", refusal: null },
    { outcome: "is refused", refusal: "Store is read only" },
  ])("keeps nothing of a write that $outcome", async ({ refusal }) => {
    const host = hostWith({});
    host.refuseSecrets(refusal);
    const writes = () =>
      host.queryClient
        .getMutationCache()
        .findAll({ mutationKey: secretWritesKey("host", "claude-work") });

    const written = host.writer().saveSecrets([{ key: "apiKey", value: "sk-test" }]);
    const outcome = written.then(
      () => null,
      (error: Error) => error.message,
    );
    if (!refusal) {
      await expect.poll(() => host.snapshots.length).toBe(1);
      host.snapshots[0]?.("after");
    }

    expect(await outcome).toBe(refusal);
    await expect.poll(writes).toEqual([]);
  });
});

describe("readMissingSecret", () => {
  const visibleWhen = { key: "mode", equals: "key" };
  const field = { type: "secret" as const, key: "apiKey", label: "API key", required: true };
  const read = (mode: string, stored: boolean) =>
    readMissingSecret({
      fields: [{ ...field, visibleWhen }],
      values: { mode },
      secretStatus: { apiKey: stored },
    });

  it("names a required secret only while its field is shown and unset", () => {
    expect(read("key", false)).toBe("API key");
    expect(read("key", true)).toBeNull();
    expect(read("account", false)).toBeNull();
  });
});
