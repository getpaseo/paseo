import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type {
  ProviderCatalog,
  ProviderConnection,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import {
  buildKimiCatalog,
  CACHE_KEY_NAMESPACE,
  discoverKimiCatalog,
  wrapKimiProvider,
} from "./provider.js";
import { resolveKimiAccounts } from "./accounts.js";
import { discover } from "./usage.js";

const HOME = homedir();
const HOME_A = join(HOME, ".kimi-code");
const HOME_B = join(HOME, ".kimi-code-b");

function fakeDelegate(): {
  registration: ProviderRegistration;
  connections: ProviderConnection[];
} {
  const connections: ProviderConnection[] = [];
  const registration: ProviderRegistration = {
    id: "kimi",
    label: "Kimi Code",
    async connect() {
      const base: ProviderConnection = {
        version: 1,
        capabilities: [],
        onEvent: () => () => {},
        send: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      };
      connections.push(base);
      return base;
    },
  };
  return { registration, connections };
}

const connectRequest = { versions: [1], capabilities: [] };

function openSession(model: string, env: Record<string, string> = {}) {
  return {
    type: "session.open" as const,
    requestId: "r1",
    sessionId: "s1",
    config: {
      cwd: process.cwd(),
      env,
      model,
      persist: false,
    },
    history: "skip" as const,
  };
}

describe("session.open model rewrite and env injection", () => {
  test("B: forwards native base model and B home; keeps outer suffixed id in caller state", async () => {
    const delegate = fakeDelegate();
    const provider = wrapKimiProvider(delegate.registration);
    const connection = await provider.connect(connectRequest);

    const sent = openSession("kimi-code/k3.1-pro@b", { FOO: "1" });
    await connection.send(sent);

    const base = delegate.connections[0];
    expect(base.send).toHaveBeenCalledTimes(1);
    const forwarded = (base.send as unknown as vi.Mock).mock.calls[0][0];

    expect(forwarded.config.model).toBe("kimi-code/k3.1-pro");
    expect(forwarded.config.env.KIMI_CODE_HOME).toBe(HOME_B);
    expect(forwarded.config.env.FOO).toBe("1");
    // The caller's original input keeps the suffixed selection id.
    expect(sent.config.model).toBe("kimi-code/k3.1-pro@b");
    expect(sent.config.env.KIMI_CODE_HOME).toBeUndefined();

    await connection.close();
    await provider.dispose();
  });

  test("A: forwards native base model and A home", async () => {
    const delegate = fakeDelegate();
    const provider = wrapKimiProvider(delegate.registration);
    const connection = await provider.connect(connectRequest);

    const sent = openSession("kimi-code/k3@a");
    await connection.send(sent);

    const base = delegate.connections[0];
    const forwarded = (base.send as unknown as vi.Mock).mock.calls[0][0];
    expect(forwarded.config.model).toBe("kimi-code/k3");
    expect(forwarded.config.env.KIMI_CODE_HOME).toBe(HOME_A);

    await connection.close();
    await provider.dispose();
  });

  test("non-open input passes through unchanged", async () => {
    const delegate = fakeDelegate();
    const provider = wrapKimiProvider(delegate.registration);
    const connection = await provider.connect(connectRequest);

    const prompt = {
      type: "session.prompt" as const,
      sessionId: "s1",
      prompt: { clientMessageId: "m1", delivery: "auto", input: { type: "message", content: [] } },
    };

    await connection.send(prompt);
    const base = delegate.connections[0];
    expect(base.send).toHaveBeenCalledWith(prompt);

    await connection.close();
    await provider.dispose();
  });

  test("dispose closes every still-open tracked connection", async () => {
    const delegate = fakeDelegate();
    const provider = wrapKimiProvider(delegate.registration);
    const first = await provider.connect(connectRequest);
    await provider.connect(connectRequest);

    await first.close();
    await provider.dispose();

    expect(delegate.connections[0].close).toHaveBeenCalled();
    expect(delegate.connections[1].close).toHaveBeenCalled();
  });
});

describe("catalog expansion transformer", () => {
  const peerCatalog: ProviderCatalog = {
    modes: [{ id: "default", label: "Default" }],
    defaultMode: "default",
    defaultModel: "kimi-code/k3.1-pro",
    models: [
      { id: "kimi-code/k3", label: "K3", thinkingOptions: [{ id: "fast", label: "Fast" }] },
      {
        id: "kimi-code/k3.1-pro",
        label: "K3.1 Pro",
        contextWindowMaxTokens: 256000,
        thinkingOptions: [{ id: "think", label: "Think", isDefault: true }],
        defaultThinkingOptionId: "think",
      },
      { id: "kimi-code/k3.1-pro-highspeed", label: "K3.1 Pro Highspeed" },
      { id: "kimi-code/k2.8", label: "K2.8" },
      { id: "kimi-code/k2.7", label: "K2.7" },
      { id: "kimi-code/k3-256k", label: "K3 256K" },
    ],
  };

  test("emits exactly the controlled 3×2 A/B rows", () => {
    const out = buildKimiCatalog(peerCatalog);
    const ids = out.models.map((model) => model.id);

    expect(ids).toEqual([
      "kimi-code/k3@a",
      "kimi-code/k3@b",
      "kimi-code/k3.1-pro@a",
      "kimi-code/k3.1-pro@b",
      "kimi-code/k3.1-pro-highspeed@a",
      "kimi-code/k3.1-pro-highspeed@b",
    ]);
  });

  test("drops non-controlled peer models with no account home", () => {
    const out = buildKimiCatalog(peerCatalog);
    const ids = out.models.map((model) => model.id);

    expect(ids).not.toContain("kimi-code/k2.8");
    expect(ids).not.toContain("kimi-code/k2.7");
    expect(ids).not.toContain("kimi-code/k3-256k");
    for (const model of out.models) {
      expect(model.metadata?.account).toBeDefined();
      expect(model.metadata?.home).toBeDefined();
    }
  });

  test("first A row is the default; other rows are not flagged", () => {
    const out = buildKimiCatalog(peerCatalog);
    expect(out.models[0].isDefault).toBe(true);
    expect(out.models.slice(1).every((model) => model.isDefault === undefined)).toBe(true);
  });

  test("preserves peer thinking options, default thinking option and context window", () => {
    const out = buildKimiCatalog(peerCatalog);
    const proB = out.models.find((model) => model.id === "kimi-code/k3.1-pro@b")!;

    expect(proB.thinkingOptions).toEqual(peerCatalog.models[1].thinkingOptions);
    expect(proB.defaultThinkingOptionId).toBe("think");
    expect(proB.contextWindowMaxTokens).toBe(256000);
    expect(proB.label).toBe("K3.1 Pro");
    expect(proB.aliases).toEqual(["kimi-code/k3.1-pro"]);
    expect(proB.metadata).toMatchObject({ account: "b", base: "kimi-code/k3.1-pro" });
  });

  test("keeps modes and remaps a controlled default model onto its A row", () => {
    const out = buildKimiCatalog(peerCatalog);
    expect(out.modes).toEqual(peerCatalog.modes);
    expect(out.defaultMode).toBe("default");
    expect(out.defaultModel).toBe("kimi-code/k3.1-pro@a");
  });

  test("uncontrolled peer default model falls back to the first A row", () => {
    const out = buildKimiCatalog({ ...peerCatalog, defaultModel: "kimi-code/k2.8" });
    expect(out.defaultModel).toBe("kimi-code/k3@a");
  });

  test("shares /me with usage and catalog keys and keeps the last good identity", async () => {
    vi.useFakeTimers();
    const root = mkdtempSync(join(tmpdir(), "kimi-provider-profile-"));
    const accountHome = join(root, ".kimi-code-b");
    mkdirSync(join(accountHome, "credentials"), { recursive: true });
    writeFileSync(
      join(accountHome, "credentials", "kimi-code.json"),
      JSON.stringify({ access_token: "fake-panel-token" }),
    );
    const previous = {
      KIMI_CODE_HOMES: process.env.KIMI_CODE_HOMES,
      KIMI_TOKEN: process.env.KIMI_TOKEN,
      KIMI_API_KEY: process.env.KIMI_API_KEY,
    };
    process.env.KIMI_CODE_HOMES = accountHome;
    delete process.env.KIMI_TOKEN;
    delete process.env.KIMI_API_KEY;
    let profileRequests = 0;
    let profileResponse = () =>
      Response.json({ nickname: "Panel Fake", user_id: "fake-panel-user" });
    const fetchApi = vi.fn<typeof fetch>(async (url, init) => {
      profileRequests += 1;
      expect(url.toString()).toBe("https://api.kimi.com/coding/v1/me");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fake-panel-token");
      return profileResponse();
    });
    const provider = wrapKimiProvider(
      fakeDelegate().registration,
      () => [],
      (env) => resolveKimiAccounts({ env, fetchApi }),
    );

    try {
      const firstKey = await provider.getCatalogCacheKey?.({ scope: "global" });
      const usageAccounts = await discover(fetchApi);
      const discovered = await discoverKimiCatalog(peerCatalog, {
        env: process.env,
        fetchApi,
      });

      expect(usageAccounts.map((account) => account.label)).toEqual(["Panel Fake"]);
      expect(discovered.catalog.models.map((model) => model.description)).toEqual([
        "Panel Fake",
        "Panel Fake",
        "Panel Fake",
      ]);
      expect(discovered.catalog.models.map((model) => model.label)).toEqual([
        "K3",
        "K3.1 Pro",
        "K3.1 Pro Highspeed",
      ]);
      expect(discovered.catalog.models.map((model) => model.id)).toEqual([
        "kimi-code/k3@a",
        "kimi-code/k3.1-pro@a",
        "kimi-code/k3.1-pro-highspeed@a",
      ]);
      expect(profileRequests).toBe(1);
      expect(await provider.getCatalogCacheKey?.({ scope: "global" })).toBe(firstKey);
      expect(profileRequests).toBe(1);

      profileResponse = () =>
        Response.json({ nickname: "Renamed Fake", user_id: "fake-panel-user" });
      await vi.advanceTimersByTimeAsync(60_000);
      const renamedKey = await provider.getCatalogCacheKey?.({ scope: "global" });
      expect(renamedKey).not.toBe(firstKey);
      expect(profileRequests).toBe(2);
      const renamed = await discoverKimiCatalog(peerCatalog, { env: process.env, fetchApi });
      expect(renamed.catalog.models.map((model) => model.description)).toEqual([
        "Renamed Fake",
        "Renamed Fake",
        "Renamed Fake",
      ]);
      expect(profileRequests).toBe(2);

      profileResponse = () => new Response(null, { status: 503 });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await provider.getCatalogCacheKey?.({ scope: "global" })).toBe(renamedKey);
      expect(await provider.getCatalogCacheKey?.({ scope: "global" })).toBe(renamedKey);
      expect(profileRequests).toBe(3);

      profileResponse = () => Response.json({ nickname: "", username: null, user_id: null });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await provider.getCatalogCacheKey?.({ scope: "global" })).toBe(renamedKey);
      expect(profileRequests).toBe(4);
    } finally {
      vi.useRealTimers();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("catalog cache key isolation", () => {
  const emptyIdentityHash = createHash("sha256").update("[]").digest("hex");

  test("prefixes the delegate key with the fixed namespace and delegates the call", async () => {
    const delegateKeySpy = vi.fn(async () => "delegate-key");
    const delegate: ProviderRegistration = {
      id: "kimi",
      label: "Kimi Code",
      getCatalogCacheKey: delegateKeySpy,
    };
    const provider = wrapKimiProvider(
      delegate,
      () => [],
      async () => [],
    );

    const key = await provider.getCatalogCacheKey?.({});

    expect(delegateKeySpy).toHaveBeenCalledTimes(1);
    expect(key).toBe(`${CACHE_KEY_NAMESPACE}:delegate-key:${emptyIdentityHash}`);
  });

  test("falls back to a default segment when the delegate exposes no key", async () => {
    const delegate: ProviderRegistration = { id: "kimi", label: "Kimi Code" };
    const provider = wrapKimiProvider(
      delegate,
      () => [],
      async () => [],
    );

    const key = await provider.getCatalogCacheKey?.({});

    expect(key).toBe(`${CACHE_KEY_NAMESPACE}:default:${emptyIdentityHash}`);
  });

  test("keeps identity hashes stable across account order and changes them after a rename", async () => {
    const accounts = [
      {
        key: "b",
        home: "/fake/b",
        label: "Before Fake",
        userId: "fake-user-b",
        usageKey: "fake-b",
        input: { store: "file" as const, locator: "/fake/b/credentials.json" },
      },
      {
        key: "a",
        home: "/fake/a",
        label: "Stable Fake",
        userId: "fake-user-a",
        usageKey: "fake-a",
        input: { store: "file" as const, locator: "/fake/a/credentials.json" },
      },
    ];
    const provider = wrapKimiProvider(
      fakeDelegate().registration,
      () => [],
      async () => accounts,
    );

    const first = await provider.getCatalogCacheKey?.({ scope: "global" });
    accounts.reverse();
    const reordered = await provider.getCatalogCacheKey?.({ scope: "global" });
    expect(reordered).toBe(first);

    accounts[1].label = "After Fake";
    const renamed = await provider.getCatalogCacheKey?.({ scope: "global" });
    expect(renamed).not.toBe(first);
  });
});

describe("account stays fixed for the conversation", () => {
  function emittingDelegate(): {
    registration: ProviderRegistration;
    connections: { send: vi.Mock; emit(event: unknown): void }[];
  } {
    const connections: { send: vi.Mock; emit(event: unknown): void }[] = [];
    const registration: ProviderRegistration = {
      id: "kimi",
      label: "Kimi Code",
      async connect() {
        const listeners = new Set<(event: unknown) => void>();
        const base = {
          version: 1,
          capabilities: [],
          onEvent(listener: (event: unknown) => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          send: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
          emit(event: unknown) {
            for (const listener of listeners) listener(event);
          },
        };
        connections.push(base);
        return base as unknown as ProviderConnection;
      },
    };
    return { registration, connections };
  }

  test("session.config keeps the suffix of the selected account", async () => {
    const delegate = emittingDelegate();
    const provider = wrapKimiProvider(delegate.registration);
    const connection = await provider.connect(connectRequest);
    await connection.send(openSession("kimi-code/k3.1-pro@b"));

    const events: { config?: { model?: string } }[] = [];
    connection.onEvent((event) => events.push(event as { config?: { model?: string } }));

    delegate.connections[0].emit({
      type: "session.config",
      sessionId: "s1",
      config: { model: "kimi-code/k3.1-pro" },
    });

    expect(events.at(-1)?.config?.model).toBe("kimi-code/k3.1-pro@b");
    await provider.dispose();
  });

  test("configure rejects switching to another account in the same conversation", async () => {
    const delegate = emittingDelegate();
    const provider = wrapKimiProvider(delegate.registration);
    const connection = await provider.connect(connectRequest);
    await connection.send(openSession("kimi-code/k3.1-pro@b"));
    delegate.connections[0].send.mockClear();

    await expect(
      connection.send({
        type: "session.configure",
        requestId: "r2",
        sessionId: "s1",
        changes: { model: "kimi-code/k3@a" },
      } as never),
    ).rejects.toThrow(/cannot be switched/);

    expect(delegate.connections[0].send).not.toHaveBeenCalled();
    await provider.dispose();
  });

  test("configure within the account forwards the native base model", async () => {
    const delegate = emittingDelegate();
    const provider = wrapKimiProvider(delegate.registration);
    const connection = await provider.connect(connectRequest);
    await connection.send(openSession("kimi-code/k3@b"));
    delegate.connections[0].send.mockClear();

    await connection.send({
      type: "session.configure",
      requestId: "r3",
      sessionId: "s1",
      changes: { model: "kimi-code/k3.1-pro@b" },
    } as never);

    expect(delegate.connections[0].send.mock.calls[0][0].changes.model).toBe("kimi-code/k3.1-pro");
    await provider.dispose();
  });
});
