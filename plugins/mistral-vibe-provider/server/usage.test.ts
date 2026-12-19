import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inputSchema, type UsageInput } from "../shared/input.js";
import { discover, fetchUsage, type UsageEnvironment } from "./usage.js";

const BUDGET_URL = "https://api.mistral.ai/v1/billing/budget";
const ENV_KEY: UsageInput = { store: "env", locator: "MISTRAL_API_KEY" };

interface BillingRequest {
  url: string;
  method: string | undefined;
  redirect: RequestRedirect | undefined;
  authorization: string | null;
  accept: string | null;
}

interface CredentialStores {
  environment(overrides?: Partial<UsageEnvironment>): UsageEnvironment;
  envFile(): string;
  setEnvKey(key: string): void;
  writeEnvFile(content: string): void;
}

/** A billing API that answers every request, recording what it was sent. */
function fakeBilling(stores: CredentialStores, body: unknown, status = 200) {
  const requests: BillingRequest[] = [];
  const answer: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      method: init?.method,
      redirect: init?.redirect,
      authorization: headers.get("authorization"),
      accept: headers.get("accept"),
    });
    return new Response(JSON.stringify(body), { status });
  };
  return { requests, env: stores.environment({ fetch: answer }) };
}

function billingEnv(stores: CredentialStores, body: unknown, status = 200): UsageEnvironment {
  return fakeBilling(stores, body, status).env;
}

/**
 * One machine per test: its own environment variables, its own temporary home with a real
 * `.env` file, and a Keychain that holds nothing, so a developer's real login can never leak in
 * and nothing process-wide is touched.
 */
function useCredentialStores(): CredentialStores {
  let homeDir = "";
  let variables: Record<string, string | undefined> = {};

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "vibe-home-"));
    variables = { VIBE_HOME: homeDir };
  });
  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  return {
    environment: (overrides = {}) => ({
      fetch: async () => {
        throw new Error("unexpected network request");
      },
      platform: "linux",
      variables,
      homeDir,
      readKeychain: async () => undefined,
      ...overrides,
    }),
    envFile: () => join(homeDir, ".env"),
    setEnvKey(key) {
      variables["MISTRAL_API_KEY"] = key;
    },
    writeEnvFile(content) {
      writeFileSync(join(homeDir, ".env"), content);
    },
  };
}

/** The key a fetch would send after discovering it, or undefined when nothing was discovered. */
async function discoveredKey(
  stores: CredentialStores,
  env: UsageEnvironment,
): Promise<string | undefined> {
  const [account] = await discover(env);
  if (!account) return undefined;
  const billing = fakeBilling(stores, { vibe_budget: { usage_percentage: 1 } });
  await fetchUsage(inputSchema.parse(account.input), { ...env, fetch: billing.env.fetch });
  return billing.requests[0]?.authorization?.replace(/^Bearer /, "");
}

describe("mistral vibe credential discovery", () => {
  const stores = useCredentialStores();

  it("reports the monthly Vibe budget using the discovered login", async () => {
    stores.setEnvKey("test-key");
    const billing = fakeBilling(stores, {
      vibe_budget: {
        usage_percentage: 0.35560608,
        initial_budget: 255,
        currency: "EUR",
        reset_at: "2026-12-01T00:00:00Z",
        payg_enabled: false,
      },
    });

    const [account] = await discover(billing.env);
    const report = await fetchUsage(inputSchema.parse(account?.input), billing.env);

    expect(billing.requests.map((request) => request.authorization)).toEqual(["Bearer test-key"]);
    expect(report).toMatchObject({
      status: "available",
      windows: [
        expect.objectContaining({
          id: "monthly",
          summary: true,
          usedPct: 0.35560608,
          resetsAt: "2026-12-01T00:00:00Z",
        }),
      ],
      details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
    });
  });

  it("prefers the process env over VIBE_HOME/.env, and exposes neither key", async () => {
    stores.writeEnvFile('# comment\nexport MISTRAL_API_KEY="dotenv-key"\n');
    const env = stores.environment();
    const fromDotenv = await discover(env);
    expect(fromDotenv).toEqual([
      expect.objectContaining({
        harness: "Vibe",
        input: { store: "dotenv", locator: stores.envFile() },
      }),
    ]);
    expect(await discoveredKey(stores, env)).toBe("dotenv-key");

    stores.setEnvKey("env-key");
    const fromEnv = await discover(env);
    expect(fromEnv[0]?.input).toEqual(ENV_KEY);
    expect(JSON.stringify([...fromDotenv, ...fromEnv])).not.toMatch(/dotenv-key|env-key/);
  });

  it("falls back to the macOS Keychain after the env and .env", async () => {
    const services: string[] = [];
    const mac = stores.environment({
      platform: "darwin",
      readKeychain: async (service) => {
        services.push(service);
        return "keychain-key";
      },
    });

    const [account] = await discover(mac);
    expect(inputSchema.parse(account?.input)).toEqual({
      store: "keychain",
      locator: "ai.mistral.vibe",
    });
    expect(await discoveredKey(stores, mac)).toBe("keychain-key");

    stores.writeEnvFile("MISTRAL_API_KEY=dotenv-key\n");
    expect(await discoveredKey(stores, mac)).toBe("dotenv-key");
    expect(services.every((service) => service === "ai.mistral.vibe")).toBe(true);
  });

  it("never reads the Keychain off macOS", async () => {
    const linux = stores.environment({
      readKeychain: async () => {
        throw new Error("Keychain read off macOS");
      },
    });
    expect(await discover(linux)).toEqual([]);
  });

  it.each([
    ["plain", "MISTRAL_API_KEY=plain-key\n", "plain-key"],
    ["export prefix", "export MISTRAL_API_KEY=plain-key\n", "plain-key"],
    ["spaces around =", "MISTRAL_API_KEY = plain-key  \n", "plain-key"],
    ["double quotes", 'MISTRAL_API_KEY="plain-key"\n', "plain-key"],
    ["single quotes", "MISTRAL_API_KEY='plain-key'\n", "plain-key"],
    ["CRLF line endings", "MISTRAL_API_KEY=plain-key\r\nOTHER=1\r\n", "plain-key"],
    ["inline comment after unquoted value", "MISTRAL_API_KEY=plain-key # personal\n", "plain-key"],
    ["inline comment after quoted value", 'MISTRAL_API_KEY="plain-key" # personal\n', "plain-key"],
    ["# inside a value without leading space", "MISTRAL_API_KEY=plain#key\n", "plain#key"],
    ["last assignment wins", "MISTRAL_API_KEY=old-key\nMISTRAL_API_KEY=new-key\n", "new-key"],
    [
      "other variables around it",
      "OTHER=1\n\n# note\nMISTRAL_API_KEY=plain-key\nTAIL=2",
      "plain-key",
    ],
  ])("reads the .env key like Vibe does: %s", async (_name, content, expected) => {
    stores.writeEnvFile(content);
    expect(await discoveredKey(stores, stores.environment())).toBe(expected);
  });

  it.each([
    ["commented out", "# MISTRAL_API_KEY=plain-key\n"],
    ["empty value", "MISTRAL_API_KEY=\n"],
    ["empty quoted value", 'MISTRAL_API_KEY=""\n'],
    ["cleared by a later empty assignment", "MISTRAL_API_KEY=old-key\nMISTRAL_API_KEY=\n"],
    ["a different variable", "NOT_MISTRAL_API_KEY=plain-key\n"],
    ["no assignment", "MISTRAL_API_KEY\n"],
  ])("discovers no account when the .env is %s", async (_name, content) => {
    stores.writeEnvFile(content);
    expect(await discover(stores.environment())).toEqual([]);
  });

  it("returns no account for a custom-provider setup without a Mistral key", async () => {
    // OpenRouter-style Vibe: config.toml names OPENROUTER_API_KEY, never MISTRAL_API_KEY.
    stores.writeEnvFile("OPENROUTER_API_KEY=or-key\n");
    expect(await discover(stores.environment())).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "does not block on a .env that is not a regular file",
    async () => {
      await execCommand("mkfifo", [stores.envFile()]);
      expect(await discover(stores.environment())).toEqual([]);
    },
  );
});

describe("mistral vibe credential safety", () => {
  const stores = useCredentialStores();
  const secret = "never-leak-this-key";

  it.each([
    ["a malformed key with an embedded newline", `${secret}\nsecond-line`],
    ["a key with a trailing space", `${secret} `],
    ["a key with non-ASCII characters", `${secret}é`],
  ])("rejects %s without sending or quoting it", async (_name, key) => {
    stores.setEnvKey(key);
    const billing = fakeBilling(stores, { vibe_budget: { usage_percentage: 1 } });

    await expect(fetchUsage(ENV_KEY, billing.env)).rejects.toMatchObject({
      message: "Mistral Vibe login is not a valid API key (check for stray whitespace)",
    });
    expect(billing.requests).toEqual([]);
  });

  it("does not forward a fetch error that echoes the request headers", async () => {
    stores.setEnvKey(secret);
    const echoing = stores.environment({
      fetch: async (_input, init) => {
        throw new TypeError(`Invalid header ${JSON.stringify(init?.headers)}`);
      },
    });

    await expect(fetchUsage(ENV_KEY, echoing)).rejects.toMatchObject({
      message: "Could not reach the Mistral billing API",
    });
  });

  it("reports HTTP and body failures without the key", async () => {
    stores.setEnvKey(secret);
    const html = stores.environment({ fetch: async () => new Response("<html>", { status: 200 }) });

    await expect(fetchUsage(ENV_KEY, billingEnv(stores, {}, 500))).rejects.toMatchObject({
      message: "Mistral billing API returned 500",
    });
    await expect(fetchUsage(ENV_KEY, html)).rejects.toMatchObject({
      message: "Mistral returned an unreadable billing response",
    });
  });
});

describe("Mistral billing quotas", () => {
  const stores = useCredentialStores();

  beforeEach(() => {
    stores.setEnvKey("synthetic-billing-key");
  });

  it("reports independent Vibe and API allowances without changing the Vibe window identity", async () => {
    const report = await fetchUsage(
      ENV_KEY,
      billingEnv(stores, {
        vibe_budget: {
          usage_percentage: 3.65,
          reset_at: "2026-12-01T00:00:00Z",
          payg_enabled: false,
        },
        api_budget: { usage_percentage: 25, reset_at: "2026-12-15T00:00:00Z", payg_enabled: true },
      }),
    );

    expect(report).toEqual({
      status: "available",
      windows: [
        {
          id: "monthly",
          label: "Monthly",
          shortLabel: "mo",
          summary: true,
          usedPct: 3.65,
          remainingPct: 96.35,
          resetsAt: "2026-12-01T00:00:00Z",
          tone: "ok",
        },
        {
          id: "api_monthly",
          label: "API · Monthly",
          shortLabel: "API",
          summary: true,
          usedPct: 25,
          remainingPct: 75,
          resetsAt: "2026-12-15T00:00:00Z",
          tone: "ok",
        },
      ],
      details: [
        { id: "extra_usage", label: "Extra usage", value: "Disabled" },
        { id: "api_extra_usage", label: "API extra usage", value: "Enabled" },
      ],
    });
  });

  it("preserves Vibe-only reports and does not invent an API allowance", async () => {
    const report = await fetchUsage(
      ENV_KEY,
      billingEnv(stores, { vibe_budget: { usage_percentage: 0, payg_enabled: null } }),
    );
    expect(report).toEqual({
      status: "available",
      windows: [
        {
          id: "monthly",
          label: "Monthly",
          shortLabel: "mo",
          summary: true,
          usedPct: 0,
          remainingPct: 100,
          resetsAt: null,
          tone: "ok",
        },
      ],
      details: [],
    });
  });

  it("shows an API-only allowance even when no Vibe budget is present", async () => {
    const report = await fetchUsage(
      ENV_KEY,
      billingEnv(stores, { vibe_budget: null, api_budget: { usage_percentage: 110 } }),
    );
    expect(report).toEqual({
      status: "available",
      windows: [
        {
          id: "api_monthly",
          label: "API · Monthly",
          shortLabel: "API",
          summary: true,
          usedPct: 110,
          remainingPct: 0,
          resetsAt: null,
          tone: "danger",
        },
      ],
      details: [],
    });
  });

  it("keeps a valid API allowance visible when the Vibe allowance is malformed", async () => {
    const report = await fetchUsage(
      ENV_KEY,
      billingEnv(stores, {
        vibe_budget: { usage_percentage: "0" },
        api_budget: { usage_percentage: 70 },
      }),
    );
    expect(report).toEqual({
      status: "available",
      windows: [
        {
          id: "api_monthly",
          label: "API · Monthly",
          shortLabel: "API",
          summary: true,
          usedPct: 70,
          remainingPct: 30,
          resetsAt: null,
          tone: "warning",
        },
      ],
      details: [
        {
          id: "monthly_invalid",
          label: "Monthly",
          value: "Usage unavailable: invalid allowance data",
        },
      ],
    });
  });

  it.each([
    {},
    { vibe_budget: null, api_budget: null },
    { vibe_budget: { usage_percentage: -1 } },
    { vibe_budget: { usage_percentage: null } },
    { api_budget: { usage_percentage: "0" } },
    { api_budget: { usage_percentage: 0, reset_at: "not-a-date" } },
  ])("reports missing or invalid quota as unavailable, never zero usage (%j)", async (budget) => {
    expect(await fetchUsage(ENV_KEY, billingEnv(stores, budget))).toEqual({
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: "Mistral returned no valid Vibe or API allowance. Missing data is not zero usage.",
      },
    });
  });

  it("distinguishes billing permission denial from invalid credentials", async () => {
    expect(await fetchUsage(ENV_KEY, billingEnv(stores, {}, 403))).toEqual({
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail:
          "Mistral denied billing access (403). The key may lack see_org_inference_usage permission.",
      },
    });
    expect(await fetchUsage(ENV_KEY, billingEnv(stores, {}, 401))).toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status: 401, refreshedBy: "vibe" },
    });
  });

  it("reports unsupported billing endpoints and transient HTTP failures explicitly", async () => {
    expect(await fetchUsage(ENV_KEY, billingEnv(stores, {}, 404))).toEqual({
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: "Mistral's billing allowance endpoint is unavailable for this account (404).",
      },
    });
    await expect(fetchUsage(ENV_KEY, billingEnv(stores, {}, 429))).rejects.toThrow(
      "Mistral billing API returned 429",
    );
  });

  it("uses a read-only request to the fixed billing host without following redirects", async () => {
    const billing = fakeBilling(stores, { vibe_budget: { usage_percentage: 1 } });
    const report = await fetchUsage(ENV_KEY, billing.env);
    expect(billing.requests).toEqual([
      {
        url: BUDGET_URL,
        method: "GET",
        redirect: "error",
        authorization: "Bearer synthetic-billing-key",
        accept: "application/json",
      },
    ]);
    expect(JSON.stringify(report)).not.toContain("synthetic-billing-key");
  });
});
