import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { KIMI_ACCOUNTS, parseModelId, resolveKimiAccounts, resolveSessionEnv } from "./accounts.js";

const HOME = homedir();
const HOME_A = join(HOME, ".kimi-code");
const HOME_B = join(HOME, ".kimi-code-b");

describe("account table", () => {
  test("A is the first/default account and B is the second home", () => {
    expect(KIMI_ACCOUNTS.map((account) => account.key)).toEqual(["a", "b"]);
    expect(KIMI_ACCOUNTS[0].home).toBe(HOME_A);
    expect(KIMI_ACCOUNTS[1].home).toBe(HOME_B);
  });
});

describe("model id parsing", () => {
  test("splits base model and account suffix", () => {
    const parsed = parseModelId("kimi-code/k3.1-pro@b");
    expect(parsed.base).toBe("kimi-code/k3.1-pro");
    expect(parsed.account.key).toBe("b");
    expect(parsed.account.home).toBe(HOME_B);
  });

  test("missing suffix resolves to default account A", () => {
    const parsed = parseModelId("kimi-code/k3");
    expect(parsed.base).toBe("kimi-code/k3");
    expect(parsed.account.key).toBe("a");
    expect(parsed.account.home).toBe(HOME_A);
  });

  test("unknown suffix falls back to default account A", () => {
    const parsed = parseModelId("kimi-code/k3@zzz");
    expect(parsed.account.key).toBe("a");
  });

  test("undefined model resolves to default account A", () => {
    expect(parseModelId(undefined).account.key).toBe("a");
  });
});

describe("session env resolution", () => {
  test("injects B home for the B account and preserves existing env", () => {
    const env = resolveSessionEnv({
      model: "kimi-code/k3.1-pro@b",
      env: { FOO: "1" },
    });
    expect(env.KIMI_CODE_HOME).toBe(HOME_B);
    expect(env.FOO).toBe("1");
  });

  test("injects A home for the A account", () => {
    const env = resolveSessionEnv({ model: "kimi-code/k3@a" });
    expect(env.KIMI_CODE_HOME).toBe(HOME_A);
  });

  test("does not require an existing env object", () => {
    const env = resolveSessionEnv({ model: undefined });
    expect(env.KIMI_CODE_HOME).toBe(HOME_A);
  });
});

describe("account profile names", () => {
  let root: string;
  let homes: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "kimi-accounts-"));
    homes = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  function addHome(name: string, accessToken: string): string {
    const home = join(root, name);
    mkdirSync(join(home, "credentials"), { recursive: true });
    writeFileSync(
      join(home, "credentials", "kimi-code.json"),
      JSON.stringify({ access_token: accessToken }),
    );
    homes.push(home);
    return home;
  }

  function resolve(fetchApi: typeof fetch) {
    return resolveKimiAccounts({
      env: { KIMI_CODE_HOMES: homes.join(delimiter) },
      home: root,
      fetchApi,
    });
  }

  test("prefers the existing account's explicit displayName", async () => {
    const home = addHome("account", "fake-explicit-token");
    const fetchApi = vi.fn<typeof fetch>(async () =>
      Response.json({
        nickname: "Nickname Fake",
        username: "Username Fake",
        user_id: "fake-user-1234",
      }),
    );

    const accounts = await resolveKimiAccounts({
      env: { KIMI_CODE_HOMES: home },
      home: root,
      fetchApi,
      configuredAccounts: [{ key: "a", home, displayName: "Explicit Fake" }],
    });

    expect(accounts.map((account) => account.label)).toEqual(["Explicit Fake"]);
  });

  test.each([
    {
      profile: {
        nickname: "Nickname Fake",
        username: "Username Fake",
        user_id: "fake-user-1234",
      },
      expected: "Nickname Fake",
    },
    {
      profile: { nickname: " ", username: "Username Fake", user_id: "fake-user-1234" },
      expected: "Username Fake",
    },
    {
      profile: { nickname: null, username: "", user_id: "fake-user-1234" },
      expected: "fake-user-1234",
    },
  ])("resolves the display name from $profile", async ({ profile, expected }) => {
    addHome("account", `fake-token-${expected}`);
    const fetchApi = vi.fn<typeof fetch>(async () => Response.json(profile));

    expect((await resolve(fetchApi)).map((account) => account.label)).toEqual([expected]);
  });

  test("refreshes /me after 60 seconds and shares requests across panels", async () => {
    vi.useFakeTimers();
    addHome(".kimi-code-b", "fake-refresh-token");
    let nickname = "Before Fake";
    const fetchApi = vi.fn<typeof fetch>(async () =>
      Response.json({ nickname, user_id: "fake-user-1234" }),
    );

    const [usagePanel, providerPanel] = await Promise.all([resolve(fetchApi), resolve(fetchApi)]);
    expect(usagePanel.map((account) => account.label)).toEqual(["Before Fake"]);
    expect(providerPanel.map((account) => account.label)).toEqual(["Before Fake"]);
    expect(fetchApi).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(59_999);
    expect((await resolve(fetchApi)).map((account) => account.label)).toEqual(["Before Fake"]);
    expect(fetchApi).toHaveBeenCalledTimes(1);

    nickname = "After Fake";
    await vi.advanceTimersByTimeAsync(1);
    expect((await resolve(fetchApi)).map((account) => account.label)).toEqual(["After Fake"]);
    expect(fetchApi).toHaveBeenCalledTimes(2);
  });

  test("keeps the last good profile through failures and backs off for 15 seconds", async () => {
    vi.useFakeTimers();
    addHome(".kimi-code-b", "fake-last-good-token");
    let profileResponse = () =>
      Response.json({ nickname: "Good Fake", user_id: "fake-last-good-user" });
    const fetchApi = vi.fn<typeof fetch>(async () => profileResponse());
    const expected = [{ label: "Good Fake", userId: "fake-last-good-user" }];

    expect(await resolve(fetchApi)).toMatchObject(expected);
    profileResponse = () => new Response(null, { status: 503 });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(await resolve(fetchApi)).toMatchObject(expected);
    expect(fetchApi).toHaveBeenCalledTimes(2);
    expect(await resolve(fetchApi)).toMatchObject(expected);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(await resolve(fetchApi)).toMatchObject(expected);
    expect(fetchApi).toHaveBeenCalledTimes(2);

    profileResponse = () => Response.json({ nickname: " ", username: "", user_id: null });
    await vi.advanceTimersByTimeAsync(1);
    expect(await resolve(fetchApi)).toMatchObject(expected);
    expect(fetchApi).toHaveBeenCalledTimes(3);
  });

  test("falls back to the original home label when /me fails", async () => {
    addHome(".kimi-code-b", "fake-failed-profile-token");
    const fetchApi = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));

    expect((await resolve(fetchApi)).map((account) => account.label)).toEqual(["Kimi B"]);
  });

  test.each([
    { secondUserId: "fake-user-5678", expected: "Same Fake (5678)" },
    { secondUserId: undefined, expected: "Same Fake (2)" },
  ])("disambiguates duplicate names: $expected", async ({ secondUserId, expected }) => {
    addHome("first/.kimi-code-b", "fake-first-token");
    addHome("second/.kimi-code-b", "fake-second-token");
    const profiles = new Map<string, unknown>([
      ["Bearer fake-first-token", { nickname: "Same Fake", user_id: "fake-user-1234" }],
      ["Bearer fake-second-token", { nickname: "Same Fake", user_id: secondUserId }],
    ]);
    const fetchApi = vi.fn<typeof fetch>(async (_url, init) =>
      Response.json(profiles.get(new Headers(init?.headers).get("Authorization") ?? "")),
    );

    expect((await resolve(fetchApi)).map((account) => account.label)).toEqual([
      "Same Fake",
      expected,
    ]);
  });
});
