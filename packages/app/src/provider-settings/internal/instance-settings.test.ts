import { describe, expect, it, onTestFinished, vi } from "vitest";
import { QueryObserver } from "@tanstack/react-query";
import { providersSnapshotQueryKey } from "@/data/providers-snapshot";
import { readMissingSecret, readSettingValues } from "./instance-settings";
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

    const first = host.writer().saveValue("baseUrl", "https://llm.example.test");
    const second = host.writer().saveValue("share", true);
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

  it("unsets a value", async () => {
    const host = hostWith({ credentialSource: "api_key", baseUrl: "https://llm.example.test" });

    const write = host.writer().saveValue("baseUrl", undefined);
    await expect.poll(() => host.sent.length).toBe(1);
    host.answers[0]?.();
    await write;

    expect(host.sent).toEqual([{ credentialSource: "api_key" }]);
  });

  it("writes nothing while the host's config has not loaded", async () => {
    const host = hostWith({ credentialSource: "api_key" });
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

describe("a secret write", () => {
  it("resolves once watchers have the snapshot the host pushed ahead of its answer", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const host = hostWith({});
    const queryKey = providersSnapshotQueryKey("host");
    host.queryClient.setQueryData(queryKey, "before");
    let shown: unknown = "before";
    const screen = new QueryObserver(host.queryClient, {
      queryKey,
      queryFn: async () => "unasked",
      staleTime: Infinity,
    });
    const unmount = screen.subscribe((result) => (shown = result.data));
    // The host pushed the snapshot first; the app is still applying it when the answer arrives.
    let land = (_snapshot: string) => {};
    void host.queryClient.fetchQuery({
      queryKey,
      queryFn: () => new Promise<string>((resolve) => (land = resolve)),
      staleTime: 0,
    });
    let shownWhenWritten: unknown;
    const write = host
      .writer()
      .saveSecret("apiKey", "sk-test")
      .then(() => (shownWhenWritten = shown));
    // The host has answered and every timer has run: only the snapshot is outstanding.
    await vi.advanceTimersByTimeAsync(1000);
    expect(host.secrets).toHaveLength(1);
    expect(shownWhenWritten).toBeUndefined();

    land("after");
    await vi.advanceTimersByTimeAsync(1000);
    await write;

    expect(shownWhenWritten).toBe("after");
    unmount();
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
