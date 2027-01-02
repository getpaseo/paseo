import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type { UsageScope } from "@getpaseo/plugin/server/usage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inputSchema, type UsageInput } from "../shared/input.js";
import { createSystemEnvironment, discover, fetchUsage, type UsageEnvironment } from "./usage.js";

// Independent literals from Mistral Vibe 3.2.7's storage contract (never imported from production).
const VIBE_API_KEY_SERVICE = "ai.mistral.vibe";
const VIBE_OIDC_SERVICE = "ai.mistral.vibe.oidc";
const VIBE_OIDC_TOKENS_SLOT = "cli-oidc:v1:tokens";
const VIBE_OIDC_FALLBACK_SLOT = "cli-oidc:v1:tokens:fallback";
const VIBE_OIDC_OVERFLOW_SLOT = "cli-oidc:v1:tokens:overflow";

const BUDGET_URL = "https://api.mistral.ai/v1/billing/budget";
const WORKSPACES_URL = "https://api.mistral.ai/v1/users/me/workspaces";
const DEFAULT_ISSUER = "https://auth.mistral.ai";
const DEFAULT_CLIENT_ID = "829da7e7-628f-4795-829a-8cca609c76d4";
const DEFAULT_AUDIENCE = "https://api.mistral.ai";
const ENV_KEY: UsageInput = { store: "env" };
const GLOBAL_SCOPE: UsageScope = { kind: "global" };
const FIXED_NOW_S = 1_800_000_000;
const FIXED_NOW_MS = FIXED_NOW_S * 1000;

interface RecordedRequest {
  url: string;
  method: string | undefined;
  redirect: RequestRedirect | undefined;
  authorization: string | null;
  accept: string | null;
  orgId: string | null;
  workspaceId: string | null;
}

interface OidcBundleOverrides {
  issuer?: string;
  client_id?: string;
  audience?: string;
  subject?: string;
  email?: string;
  access_token?: string;
  refresh_token?: string | null;
  id_token?: string;
  nonce?: string;
  iat?: number;
  exp?: number;
  expires_at?: number;
  id_token_expires_at?: number | null;
  tenant?: { selection?: string; organization_id: string; workspace_id?: string } | null;
}

function makeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.synthetic-sig`;
}

function resolveBundleTenant(
  tenant: OidcBundleOverrides["tenant"],
): { selection: string; organization_id: string; workspace_id: string } | null {
  if (tenant === undefined) {
    return { selection: "", organization_id: "org-1", workspace_id: "ws-1" };
  }
  if (tenant === null) return null;
  return {
    selection: tenant.selection ?? "",
    organization_id: tenant.organization_id,
    workspace_id: tenant.workspace_id ?? "",
  };
}

function makeOidcBundle(overrides: OidcBundleOverrides = {}): {
  json: string;
  idToken: string;
} {
  const subject = overrides.subject ?? "sub-alice";
  const exp = overrides.exp ?? FIXED_NOW_S + 3600;
  const iat = overrides.iat ?? FIXED_NOW_S - 60;
  const claims: Record<string, unknown> = {
    sub: subject,
    email: overrides.email ?? "alice@example.com",
    iat,
    exp,
    ...(overrides.nonce ? { nonce: overrides.nonce } : {}),
  };
  const idToken = overrides.id_token ?? makeJwt(claims);
  const tenant = resolveBundleTenant(overrides.tenant);
  const payload: Record<string, unknown> = {
    version: 1,
    issuer: overrides.issuer ?? DEFAULT_ISSUER,
    client_id: overrides.client_id ?? DEFAULT_CLIENT_ID,
    audience: overrides.audience ?? DEFAULT_AUDIENCE,
    subject,
    access_token: overrides.access_token ?? "synthetic-access-token",
    refresh_token:
      overrides.refresh_token === undefined ? "synthetic-refresh-token" : overrides.refresh_token,
    id_token: idToken,
    expires_at: overrides.expires_at ?? FIXED_NOW_S + 3600,
    ...(overrides.id_token_expires_at === null
      ? {}
      : { id_token_expires_at: overrides.id_token_expires_at ?? exp }),
    ...(tenant === null ? {} : { tenant }),
  };
  return { json: JSON.stringify(payload), idToken };
}

interface CredentialStores {
  environment(overrides?: Partial<UsageEnvironment>): UsageEnvironment;
  vibeHome(): string;
  envFile(): string;
  oidcFile(): string;
  setEnv(name: string, value: string | undefined): void;
  setEnvKey(key: string): void;
  setApiKeyring(value: string | undefined): void;
  setOidcKeyring(value: string | undefined): void;
  keyringQueries(): ReadonlyArray<readonly [string, string]>;
  writeEnvFile(content: string): void;
  writeAuthMechanism(data: Record<string, unknown>, dir?: string): void;
  writeOidcFile(entries: Record<string, string>, dir?: string, version?: number): string;
}

function recordRequest(input: RequestInfo | URL, init?: RequestInit): RecordedRequest {
  const headers = new Headers(init?.headers);
  return {
    url: String(input),
    method: init?.method,
    redirect: init?.redirect,
    authorization: headers.get("authorization"),
    accept: headers.get("accept"),
    orgId: headers.get("x-external-organization-id"),
    workspaceId: headers.get("x-external-workspace-id"),
  };
}

/** A billing API that answers every request, recording what it was sent. */
function fakeBilling(
  stores: CredentialStores,
  body: unknown,
  status = 200,
  overrides: Partial<UsageEnvironment> = {},
) {
  const requests: RecordedRequest[] = [];
  const answer: typeof fetch = async (input, init) => {
    requests.push(recordRequest(input, init));
    return new Response(JSON.stringify(body), { status });
  };
  return { requests, env: stores.environment({ ...overrides, fetch: answer }) };
}

function billingEnv(stores: CredentialStores, body: unknown, status = 200): UsageEnvironment {
  return fakeBilling(stores, body, status).env;
}

/**
 * One machine per test: its own environment variables, its own temporary home with real
 * credential files, a fixed clock, and an empty keyring, so a developer's real login can
 * never leak in and nothing process-wide is touched.
 */
function useCredentialStores(): CredentialStores {
  let homeDir = "";
  let variables: Record<string, string | undefined> = {};
  let keyring = new Map<string, string>();
  let queries: Array<readonly [string, string]> = [];

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "vibe-home-"));
    variables = { VIBE_HOME: homeDir };
    keyring = new Map();
    queries = [];
  });
  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  return {
    environment: (overrides = {}) => {
      const platform = overrides.platform ?? "linux";
      const hasSystemKeyring = createSystemEnvironment(platform).readKeyring !== undefined;
      return {
        fetch: async () => {
          throw new Error("unexpected network request");
        },
        platform,
        variables,
        homeDir,
        now: () => FIXED_NOW_MS,
        readKeyring: hasSystemKeyring
          ? async (service, account) => {
              queries.push([service, account]);
              return keyring.get(`${service}\0${account}`);
            }
          : undefined,
        ...overrides,
      };
    },
    vibeHome: () => homeDir,
    envFile: () => join(homeDir, ".env"),
    oidcFile: () => join(homeDir, "oidc_tokens.json"),
    setEnv(name, value) {
      if (value === undefined) delete variables[name];
      else variables[name] = value;
    },
    setEnvKey(key) {
      variables["MISTRAL_API_KEY"] = key;
    },
    setApiKeyring(value) {
      const slot = `${VIBE_API_KEY_SERVICE}\0MISTRAL_API_KEY`;
      if (value === undefined) keyring.delete(slot);
      else keyring.set(slot, value);
    },
    setOidcKeyring(value) {
      const slot = `${VIBE_OIDC_SERVICE}\0${VIBE_OIDC_TOKENS_SLOT}`;
      if (value === undefined) keyring.delete(slot);
      else keyring.set(slot, value);
    },
    keyringQueries: () => queries,
    writeEnvFile(content) {
      writeFileSync(join(homeDir, ".env"), content);
    },
    writeAuthMechanism(data, dir = homeDir) {
      writeFileSync(join(dir, "auth_mechanism.json"), JSON.stringify(data));
    },
    writeOidcFile(entries, dir = homeDir, version = 1) {
      const content = JSON.stringify({ version, entries });
      writeFileSync(join(dir, "oidc_tokens.json"), content);
      return content;
    },
  };
}

/** The Bearer token a fetch would send after discovering it, or undefined when nothing was discovered. */
async function discoveredBearer(
  stores: CredentialStores,
  env: UsageEnvironment,
  scope: UsageScope = GLOBAL_SCOPE,
): Promise<string | undefined> {
  const [account] = await discover(scope, env);
  if (!account) return undefined;
  const billing = fakeBilling(stores, { vibe_budget: { usage_percentage: 1 } });
  await fetchUsage(inputSchema.parse(account.input), { ...env, fetch: billing.env.fetch });
  return billing.requests[0]?.authorization?.replace(/^Bearer /, "");
}

describe("mistral vibe API-key credential discovery", () => {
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

    const [account] = await discover(GLOBAL_SCOPE, billing.env);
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
    const fromDotenv = await discover(GLOBAL_SCOPE, env);
    expect(fromDotenv).toEqual([
      expect.objectContaining({
        harness: "Vibe",
        provider: "mistral-vibe",
        input: { store: "dotenv", path: stores.envFile() },
      }),
    ]);
    expect(await discoveredBearer(stores, env)).toBe("dotenv-key");

    stores.setEnvKey("env-key");
    const fromEnv = await discover(GLOBAL_SCOPE, env);
    expect(fromEnv[0]?.input).toEqual(ENV_KEY);
    expect(JSON.stringify([...fromDotenv, ...fromEnv])).not.toMatch(/dotenv-key|env-key/);
  });

  it("falls back to the OS keyring on macOS and Linux using Vibe's ai.mistral.vibe service", async () => {
    stores.setApiKeyring("keyring-key");
    for (const platform of ["darwin", "linux"] as const) {
      const env = stores.environment({ platform });

      const [account] = await discover(GLOBAL_SCOPE, env);
      expect(inputSchema.parse(account?.input)).toEqual({ store: "keychain" });
      expect(await discoveredBearer(stores, env)).toBe("keyring-key");
      expect(stores.keyringQueries()).toContainEqual(["ai.mistral.vibe", "MISTRAL_API_KEY"]);
    }

    stores.writeEnvFile("MISTRAL_API_KEY=dotenv-key\n");
    expect(await discoveredBearer(stores, stores.environment({ platform: "darwin" }))).toBe(
      "dotenv-key",
    );
  });

  it("selects a system keyring reader only on macOS and Linux, and honors VIBE_TEST_DISABLE_KEYRING=1", async () => {
    expect(createSystemEnvironment("darwin").readKeyring).toBeTypeOf("function");
    expect(createSystemEnvironment("linux").readKeyring).toBeTypeOf("function");
    expect(createSystemEnvironment("win32").readKeyring).toBeUndefined();

    stores.setApiKeyring("keyring-key");
    const win = stores.environment({ platform: "win32" });
    expect(win.readKeyring).toBeUndefined();
    expect(await discover(GLOBAL_SCOPE, win)).toEqual([]);
    expect(stores.keyringQueries()).toEqual([]);

    stores.setEnv("VIBE_TEST_DISABLE_KEYRING", "1");
    const disabled = stores.environment({
      platform: "darwin",
      readKeyring: async () => {
        throw new Error("Keyring read while disabled");
      },
    });
    expect(await discover(GLOBAL_SCOPE, disabled)).toEqual([]);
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
    expect(await discoveredBearer(stores, stores.environment())).toBe(expected);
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
    expect(await discover(GLOBAL_SCOPE, stores.environment())).toEqual([]);
  });

  it("returns no account for a custom-provider setup without a Mistral key", async () => {
    // OpenRouter-style Vibe: config.toml names OPENROUTER_API_KEY, never MISTRAL_API_KEY.
    stores.writeEnvFile("OPENROUTER_API_KEY=or-key\n");
    expect(await discover(GLOBAL_SCOPE, stores.environment())).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "does not block on a .env that is not a regular file",
    async () => {
      await execCommand("mkfifo", [stores.envFile()]);
      expect(await discover(GLOBAL_SCOPE, stores.environment())).toEqual([]);
    },
  );
});

describe("mistral vibe OIDC auth-account discovery and usage", () => {
  const stores = useCredentialStores();

  it("discovers a macOS Keychain OIDC sign-in (including hex-encoded output) and fetches budget with tenant headers", async () => {
    const bundle = makeOidcBundle({
      subject: "sub-mac-user",
      email: "alex@example.com",
      tenant: { selection: "", organization_id: "org-mac", workspace_id: "ws-mac" },
    });
    stores.setOidcKeyring(Buffer.from(bundle.json, "utf8").toString("hex"));
    stores.writeAuthMechanism({
      version: 1,
      mechanism: "oidc",
      source: "explicit",
      ignore_shell_api_key: true,
    });
    const billing = fakeBilling(
      stores,
      {
        vibe_budget: {
          usage_percentage: 14.5,
          reset_at: "2026-12-01T00:00:00Z",
          payg_enabled: true,
        },
        api_budget: {
          usage_percentage: 2,
          reset_at: "2026-12-01T00:00:00Z",
          payg_enabled: false,
        },
      },
      200,
      { platform: "darwin" },
    );

    const accounts = await discover(GLOBAL_SCOPE, billing.env);
    expect(accounts).toHaveLength(1);
    const account = accounts[0]!;
    expect(account.label).toBe("alex@example.com");
    expect(account.harness).toBe("Vibe");
    expect(account.provider).toBe("mistral-vibe");
    expect(account.key).toMatch(/^[a-f0-9]{64}$/);
    // Neither tokens nor raw email may appear in key or input.
    const serialized = JSON.stringify({ key: account.key, input: account.input });
    expect(serialized).not.toContain(bundle.idToken);
    expect(serialized).not.toContain("synthetic-access-token");
    expect(serialized).not.toContain("synthetic-refresh-token");
    expect(serialized).not.toContain("alex@example.com");

    const parsedInput = inputSchema.parse(account.input);
    const report = await fetchUsage(parsedInput, billing.env);

    expect(billing.requests).toEqual([
      {
        url: BUDGET_URL,
        method: "GET",
        redirect: "error",
        authorization: `Bearer ${bundle.idToken}`,
        accept: "application/json",
        orgId: "org-mac",
        workspaceId: "ws-mac",
      },
    ]);
    expect(report).toMatchObject({
      status: "available",
      windows: [
        expect.objectContaining({ id: "monthly", usedPct: 14.5 }),
        expect.objectContaining({ id: "api_monthly", usedPct: 2 }),
      ],
      details: [
        { id: "extra_usage", label: "Extra usage", value: "Enabled" },
        { id: "api_extra_usage", label: "API extra usage", value: "Disabled" },
      ],
    });
  });

  it("discovers tenant via /v1/users/me/workspaces with pagination when stored bundle has no tenant", async () => {
    const bundle = makeOidcBundle({ tenant: null });
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json });
    stores.setEnv("VIBE_CLI_OIDC_WORKSPACE_ID", "ws-page-2");

    const requests: RecordedRequest[] = [];
    const env = stores.environment({
      fetch: async (input, init) => {
        const req = recordRequest(input, init);
        requests.push(req);
        if (req.url === `${WORKSPACES_URL}?limit=100&offset=0`) {
          const page1 = Array.from({ length: 100 }, (_, i) => ({
            id: `ws-${i}`,
            organization_id: "org-first",
          }));
          return new Response(JSON.stringify({ workspaces: page1 }), { status: 200 });
        }
        if (req.url === `${WORKSPACES_URL}?limit=100&offset=100`) {
          return new Response(
            JSON.stringify({
              workspaces: [{ id: "ws-page-2", organization_id: "org-second" }],
            }),
            { status: 200 },
          );
        }
        if (req.url === BUDGET_URL) {
          return new Response(JSON.stringify({ vibe_budget: { usage_percentage: 42 } }), {
            status: 200,
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const [account] = await discover(GLOBAL_SCOPE, env);
    const report = await fetchUsage(inputSchema.parse(account?.input), env);

    expect(
      requests.map((r) => ({
        url: r.url,
        authorization: r.authorization,
        orgId: r.orgId,
        workspaceId: r.workspaceId,
      })),
    ).toEqual([
      {
        url: `${WORKSPACES_URL}?limit=100&offset=0`,
        authorization: `Bearer ${bundle.idToken}`,
        orgId: null,
        workspaceId: null,
      },
      {
        url: `${WORKSPACES_URL}?limit=100&offset=100`,
        authorization: `Bearer ${bundle.idToken}`,
        orgId: null,
        workspaceId: null,
      },
      {
        url: BUDGET_URL,
        authorization: `Bearer ${bundle.idToken}`,
        orgId: "org-second",
        workspaceId: "ws-page-2",
      },
    ]);
    expect(report).toMatchObject({
      status: "available",
      windows: [expect.objectContaining({ id: "monthly", usedPct: 42 })],
    });
  });

  it("uses VIBE_CLI_OIDC_ORGANIZATION_ID directly without calling /v1/users/me/workspaces", async () => {
    const bundle = makeOidcBundle({ tenant: null });
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json });
    stores.setEnv("VIBE_CLI_OIDC_ORGANIZATION_ID", "org-override");
    stores.setEnv("VIBE_CLI_OIDC_WORKSPACE_ID", "ws-override");

    const billing = fakeBilling(stores, { vibe_budget: { usage_percentage: 5 } });
    const [account] = await discover(GLOBAL_SCOPE, billing.env);
    await fetchUsage(inputSchema.parse(account?.input), billing.env);

    expect(billing.requests).toHaveLength(1);
    expect(billing.requests[0]).toMatchObject({
      url: BUDGET_URL,
      orgId: "org-override",
      workspaceId: "ws-override",
    });
  });

  it("reports workspace 401 as rejected and empty workspaces as no_quota", async () => {
    const bundle = makeOidcBundle({ tenant: null });
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json });

    const [account] = await discover(GLOBAL_SCOPE, stores.environment());
    const parsedInput = inputSchema.parse(account?.input);

    const rejected = await fetchUsage(
      parsedInput,
      stores.environment({ fetch: async () => new Response("{}", { status: 401 }) }),
    );
    expect(rejected).toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status: 401, refreshedBy: "vibe" },
    });

    const empty = await fetchUsage(
      parsedInput,
      stores.environment({
        fetch: async () => new Response(JSON.stringify({ workspaces: [] }), { status: 200 }),
      }),
    );
    expect(empty).toEqual({
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: "No accessible Mistral workspace found for this account.",
      },
    });
  });

  it("discovers expired OIDC accounts and reports them expired without network calls or store modifications", async () => {
    const expiredAt = FIXED_NOW_S - 600;
    const bundle = makeOidcBundle({ exp: expiredAt, id_token_expires_at: expiredAt });
    const firstFileContent = stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json });

    const env = stores.environment({
      fetch: async () => {
        throw new Error("expired OIDC token must not hit network");
      },
    });
    const [account] = await discover(GLOBAL_SCOPE, env);
    expect(account).toBeDefined();

    const report = await fetchUsage(inputSchema.parse(account?.input), env);
    expect(report).toEqual({
      status: "unavailable",
      problem: {
        kind: "expired",
        expiresAt: new Date(expiredAt * 1000).toISOString(),
        refreshedBy: "vibe",
      },
    });
    expect(readFileSync(stores.oidcFile(), "utf8")).toBe(firstFileContent);

    // Also falls back to JWT `exp` claim when `id_token_expires_at` is omitted, leaving disk untouched.
    const noFieldBundle = makeOidcBundle({ exp: expiredAt, id_token_expires_at: null });
    const secondFileContent = stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: noFieldBundle.json });
    const reportFromJwt = await fetchUsage(inputSchema.parse(account?.input), env);
    expect(reportFromJwt).toEqual({
      status: "unavailable",
      problem: {
        kind: "expired",
        expiresAt: new Date(expiredAt * 1000).toISOString(),
        refreshedBy: "vibe",
      },
    });
    expect(readFileSync(stores.oidcFile(), "utf8")).toBe(secondFileContent);
  });

  it("detects when the OIDC login switches user or organization, including via workspace lookup", async () => {
    const alice = makeOidcBundle({
      subject: "sub-alice",
      tenant: { organization_id: "org-a", workspace_id: "ws-a" },
    });
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: alice.json });
    const [account] = await discover(GLOBAL_SCOPE, stores.environment());
    const input = inputSchema.parse(account?.input);

    // 1. Different subject.
    const bob = makeOidcBundle({
      subject: "sub-bob",
      tenant: { organization_id: "org-a", workspace_id: "ws-a" },
    });
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bob.json });
    await expect(fetchUsage(input, stores.environment())).rejects.toThrow(
      "This Mistral Vibe login now belongs to a different account. Refresh the usage list.",
    );

    // 2. Same subject, cached tenant switched to another organization.
    const aliceOtherOrg = makeOidcBundle({
      subject: "sub-alice",
      tenant: { organization_id: "org-b", workspace_id: "ws-b" },
    });
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: aliceOtherOrg.json });
    await expect(fetchUsage(input, stores.environment())).rejects.toThrow(
      "This Mistral Vibe login now belongs to a different account. Refresh the usage list.",
    );

    // 3. Same subject re-signed in without cached tenant; workspace lookup returns another org
    // and must fail before requesting billing under the original card.
    const aliceNoTenant = makeOidcBundle({ subject: "sub-alice", tenant: null });
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: aliceNoTenant.json });
    const requests: string[] = [];
    const lookupOtherOrgEnv = stores.environment({
      fetch: async (url) => {
        requests.push(String(url));
        if (String(url).startsWith(WORKSPACES_URL)) {
          return new Response(
            JSON.stringify({ workspaces: [{ id: "ws-b", organization_id: "org-b" }] }),
            { status: 200 },
          );
        }
        throw new Error("billing must not be called for a mismatched organization");
      },
    });
    await expect(fetchUsage(input, lookupOtherOrgEnv)).rejects.toThrow(
      "This Mistral Vibe login now belongs to a different account. Refresh the usage list.",
    );
    expect(requests).toEqual([`${WORKSPACES_URL}?limit=100&offset=0`]);
  });

  it("honors VIBE_TOKEN_STORE overrides (memory, file, keyring) and ignores mismatched registrations", async () => {
    const bundle = makeOidcBundle();
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json });

    stores.setEnv("VIBE_TOKEN_STORE", "memory");
    expect(await discover(GLOBAL_SCOPE, stores.environment())).toEqual([]);

    stores.setEnv("VIBE_TOKEN_STORE", "keyring");
    expect(await discover(GLOBAL_SCOPE, stores.environment())).toEqual([]);

    stores.setEnv("VIBE_TOKEN_STORE", "file");
    expect(await discoveredBearer(stores, stores.environment())).toBe(bundle.idToken);

    // Mismatched issuer in stored bundle is ignored.
    stores.setEnv("VIBE_TOKEN_STORE", undefined);
    const otherIssuer = makeOidcBundle({ issuer: "https://auth.globalaegis.net" });
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: otherIssuer.json });
    expect(await discover(GLOBAL_SCOPE, stores.environment())).toEqual([]);

    // Corrupt or future-version oidc_tokens.json fails cleanly.
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json }, stores.vibeHome(), 2);
    expect(await discover(GLOBAL_SCOPE, stores.environment())).toEqual([]);
  });

  it("supports session scope, multi-account VIBE_HOME profiles, deduplication, and wrapper suppression", async () => {
    const personal = makeOidcBundle({
      subject: "sub-personal",
      email: "personal@example.com",
      tenant: { organization_id: "org-personal", workspace_id: "ws-personal" },
    });
    const workDir = join(stores.vibeHome(), "work");
    mkdirSync(workDir, { recursive: true });
    const work = makeOidcBundle({
      subject: "sub-work",
      email: "work@example.com",
      tenant: { organization_id: "org-work", workspace_id: "ws-work" },
    });
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: personal.json });
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: work.json }, workDir);

    const env = stores.environment();
    const globalAccounts = await discover(GLOBAL_SCOPE, env);
    const sameSessionAccounts = await discover(
      { kind: "session", provider: "mistral-vibe", env: { VIBE_HOME: stores.vibeHome() } },
      env,
    );
    const workAccounts = await discover(
      { kind: "session", provider: "mistral-vibe", env: { VIBE_HOME: workDir } },
      env,
    );

    expect(globalAccounts).toHaveLength(1);
    expect(sameSessionAccounts).toHaveLength(1);
    expect(workAccounts).toHaveLength(1);
    const globalAccount = globalAccounts[0]!;
    const sameSessionAccount = sameSessionAccounts[0]!;
    const workAccount = workAccounts[0]!;

    expect(globalAccount.label).toBe("personal@example.com");
    expect(globalAccount.key).toBe(sameSessionAccount.key);
    expect(workAccount.key).not.toBe(globalAccount.key);
    expect(workAccount.label).toBe("work@example.com");

    // Ignores sessions for other providers.
    expect(await discover({ kind: "session", provider: "claude", env: {} }, env)).toEqual([]);

    // Wrapper binary suppresses default local discovery.
    expect(
      await discover(
        {
          kind: "global",
          launch: { command: "/usr/local/bin/my-vibe-wrapper", args: [], env: {} },
        },
        env,
      ),
    ).toEqual([]);

    // Launch-only MISTRAL_API_KEY (absent from daemon env) suppresses reporting wrong local login.
    expect(
      await discover(
        {
          kind: "global",
          launch: {
            command: "vibe-acp",
            args: [],
            env: { MISTRAL_API_KEY: "launch-only-key" },
          },
        },
        env,
      ),
    ).toEqual([]);
  });

  it("distinguishes 403 account permission denial and rejects non-HTTPS OIDC audience", async () => {
    const bundle = makeOidcBundle();
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json });
    const [account] = await discover(GLOBAL_SCOPE, stores.environment());
    const parsed = inputSchema.parse(account?.input);

    expect(await fetchUsage(parsed, billingEnv(stores, {}, 403))).toEqual({
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail:
          "Mistral denied billing access (403). Your account may lack see_org_inference_usage permission.",
      },
    });

    await expect(
      fetchUsage(
        {
          store: "oidc",
          vibeHome: stores.vibeHome(),
          issuer: DEFAULT_ISSUER,
          clientId: DEFAULT_CLIENT_ID,
          audience: "http://api.mistral.ai",
          subjectKey: "synthetic-subject-key",
        },
        stores.environment(),
      ),
    ).rejects.toThrow("Mistral Vibe OIDC configuration has an invalid audience URL");
  });
});

describe("mistral vibe cross-platform OIDC store precedence", () => {
  const stores = useCredentialStores();

  it.each([
    {
      name: "macOS: prefers Keychain over an older SSH fallback entry",
      platform: "darwin" as const,
      winner: "keyring" as const,
    },
    {
      name: "macOS: prefers a newer SSH fallback entry over a stale Keychain entry",
      platform: "darwin" as const,
      winner: "fallback" as const,
    },
    {
      name: "Linux: prefers Secret Service over an older fallback entry",
      platform: "linux" as const,
      winner: "keyring" as const,
    },
    {
      name: "Linux: prefers a newer fallback entry over a stale Secret Service entry",
      platform: "linux" as const,
      winner: "fallback" as const,
    },
  ])("$name", async ({ platform, winner }) => {
    const keyringBundle = makeOidcBundle({
      iat: winner === "keyring" ? FIXED_NOW_S - 10 : FIXED_NOW_S - 200,
      nonce: `${platform}-kr`,
    });
    const fallbackBundle = makeOidcBundle({
      iat: winner === "fallback" ? FIXED_NOW_S - 10 : FIXED_NOW_S - 200,
      nonce: `${platform}-fb`,
    });
    stores.setOidcKeyring(keyringBundle.json);
    stores.writeOidcFile({ [VIBE_OIDC_FALLBACK_SLOT]: fallbackBundle.json });
    const expected = winner === "keyring" ? keyringBundle.idToken : fallbackBundle.idToken;
    expect(await discoveredBearer(stores, stores.environment({ platform }))).toBe(expected);
  });

  it("Linux without keyring: prefers a strictly newer plain entry over an older fallback entry", async () => {
    const olderFallback = makeOidcBundle({ iat: FIXED_NOW_S - 200, nonce: "lin-fb" });
    const newerPlain = makeOidcBundle({ iat: FIXED_NOW_S - 10, nonce: "lin-plain" });
    stores.writeOidcFile({
      [VIBE_OIDC_FALLBACK_SLOT]: olderFallback.json,
      [VIBE_OIDC_TOKENS_SLOT]: newerPlain.json,
    });
    expect(await discoveredBearer(stores, stores.environment({ platform: "linux" }))).toBe(
      newerPlain.idToken,
    );
  });

  it("Linux without keyring: breaks equal-recency ties in favor of the :fallback entry", async () => {
    const tiedFallback = makeOidcBundle({
      iat: FIXED_NOW_S - 60,
      expires_at: FIXED_NOW_S + 3600,
      nonce: "lin-fb-tie",
    });
    const tiedPlain = makeOidcBundle({
      iat: FIXED_NOW_S - 60,
      expires_at: FIXED_NOW_S + 3600,
      nonce: "lin-plain-tie",
    });
    stores.writeOidcFile({
      [VIBE_OIDC_FALLBACK_SLOT]: tiedFallback.json,
      [VIBE_OIDC_TOKENS_SLOT]: tiedPlain.json,
    });
    expect(await discoveredBearer(stores, stores.environment({ platform: "linux" }))).toBe(
      tiedFallback.idToken,
    );
  });

  it("Windows: prefers the fresher entry between overflow and plain without calling keyring", async () => {
    const newerOverflow = makeOidcBundle({ iat: FIXED_NOW_S - 10, nonce: "win-ov" });
    const olderPlain = makeOidcBundle({ iat: FIXED_NOW_S - 200, nonce: "win-plain" });
    stores.setOidcKeyring(makeOidcBundle({ iat: FIXED_NOW_S, nonce: "win-kr" }).json);
    const winEnv = stores.environment({ platform: "win32" });
    expect(winEnv.readKeyring).toBeUndefined();

    stores.writeOidcFile({
      [VIBE_OIDC_OVERFLOW_SLOT]: newerOverflow.json,
      [VIBE_OIDC_TOKENS_SLOT]: olderPlain.json,
    });
    expect(await discoveredBearer(stores, winEnv)).toBe(newerOverflow.idToken);

    const olderOverflow = makeOidcBundle({ iat: FIXED_NOW_S - 200, nonce: "win-ov-old" });
    const newerPlain = makeOidcBundle({ iat: FIXED_NOW_S - 10, nonce: "win-plain-new" });
    stores.writeOidcFile({
      [VIBE_OIDC_OVERFLOW_SLOT]: olderOverflow.json,
      [VIBE_OIDC_TOKENS_SLOT]: newerPlain.json,
    });
    expect(await discoveredBearer(stores, winEnv)).toBe(newerPlain.idToken);
    expect(stores.keyringQueries()).toEqual([]);
  });
});

describe("mistral vibe auth_mechanism.json and env precedence", () => {
  const stores = useCredentialStores();

  function seedPinnedOidcWithShellKey() {
    const bundle = makeOidcBundle();
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json });
    stores.writeAuthMechanism({
      version: 1,
      mechanism: "oidc",
      source: "explicit",
      ignore_shell_api_key: true,
    });
    stores.setEnvKey("shell-key");
    return bundle;
  }

  it("explicit OIDC with ignore_shell_api_key=true ignores shell MISTRAL_API_KEY outside CI", async () => {
    const bundle = seedPinnedOidcWithShellKey();
    expect(await discoveredBearer(stores, stores.environment())).toBe(bundle.idToken);
  });

  it("shell MISTRAL_API_KEY overrides explicit OIDC inside CI", async () => {
    seedPinnedOidcWithShellKey();
    stores.setEnv("CI", "true");
    expect(await discoveredBearer(stores, stores.environment())).toBe("shell-key");
  });

  it("VIBE_AUTH_MECHANISM=api_key forces API-key mode over explicit OIDC", async () => {
    seedPinnedOidcWithShellKey();
    stores.setEnv("VIBE_AUTH_MECHANISM", "api_key");
    expect(await discoveredBearer(stores, stores.environment())).toBe("shell-key");
  });

  it("persisted auth_mechanism=api_key ignores a dormant OIDC bundle and reads .env", async () => {
    const bundle = makeOidcBundle();
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json });
    stores.writeEnvFile("MISTRAL_API_KEY=dotenv-key\n");
    stores.writeAuthMechanism({ version: 1, mechanism: "api_key", source: "explicit" });
    expect(await discoveredBearer(stores, stores.environment())).toBe("dotenv-key");
  });

  it("persisted auth_mechanism=oidc with no OIDC tokens returns [] instead of falling back to .env", async () => {
    stores.writeEnvFile("MISTRAL_API_KEY=dotenv-key\n");
    stores.writeAuthMechanism({ version: 1, mechanism: "oidc", source: "explicit" });
    expect(await discover(GLOBAL_SCOPE, stores.environment())).toEqual([]);
  });

  it("auto mode with VIBE_CLI_OIDC_ENABLED=0 prefers .env over OIDC", async () => {
    const bundle = makeOidcBundle();
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json });
    stores.writeEnvFile("MISTRAL_API_KEY=dotenv-key\n");
    stores.setEnv("VIBE_CLI_OIDC_ENABLED", "0");
    expect(await discoveredBearer(stores, stores.environment())).toBe("dotenv-key");
  });

  it("auto mode with VIBE_CLI_OIDC_ENABLED=0 preserves OIDC when no API key exists", async () => {
    const bundle = makeOidcBundle();
    stores.writeOidcFile({ [VIBE_OIDC_TOKENS_SLOT]: bundle.json });
    stores.setEnv("VIBE_CLI_OIDC_ENABLED", "0");
    expect(await discoveredBearer(stores, stores.environment())).toBe(bundle.idToken);
  });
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

  it("reports the weekly window Mistral lists beside the monthly one, shortest-first", async () => {
    // Shape of a real /v1/billing/budget response (issue #14560), trimmed.
    const report = await fetchUsage(
      ENV_KEY,
      billingEnv(stores, {
        vibe_budget: {
          usage_percentage: 0.429260875,
          reset_at: "2027-01-22T00:00:00Z",
          payg_enabled: false,
          windows: [
            {
              name: "month",
              counts_for: "customer",
              amount: 300,
              used: 1.287782625,
              usage_percentage: 0.429260875,
              included: true,
              resets_at: "2027-01-22T00:00:00Z",
            },
            {
              name: "week",
              counts_for: "user",
              amount: null,
              used: null,
              usage_percentage: 0.44849311,
              included: true,
              resets_at: "2026-12-29T23:43:53Z",
            },
          ],
        },
        api_budget: {
          usage_percentage: 0,
          reset_at: "2027-01-22T00:00:00Z",
          payg_enabled: false,
          windows: [
            { name: "month", usage_percentage: 0, resets_at: "2027-01-22T00:00:00Z" },
            { name: "week", usage_percentage: 80, resets_at: "2026-12-29T23:43:53Z" },
          ],
        },
      }),
    );

    expect(report).toEqual({
      status: "available",
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          shortLabel: "wk",
          summary: true,
          usedPct: 0.44849311,
          remainingPct: 100 - 0.44849311,
          durationSeconds: 7 * 86_400,
          resetsAt: "2026-12-29T23:43:53Z",
          tone: "ok",
        },
        {
          id: "monthly",
          label: "Monthly",
          shortLabel: "mo",
          summary: true,
          usedPct: 0.429260875,
          remainingPct: 100 - 0.429260875,
          resetsAt: "2027-01-22T00:00:00Z",
          tone: "ok",
        },
        {
          id: "api_weekly",
          label: "API · Weekly",
          shortLabel: "API wk",
          summary: true,
          usedPct: 80,
          remainingPct: 20,
          durationSeconds: 7 * 86_400,
          resetsAt: "2026-12-29T23:43:53Z",
          tone: "warning",
        },
        {
          id: "api_monthly",
          label: "API · Monthly",
          shortLabel: "API",
          summary: true,
          usedPct: 0,
          remainingPct: 100,
          resetsAt: "2027-01-22T00:00:00Z",
          tone: "ok",
        },
      ],
      details: [
        { id: "extra_usage", label: "Extra usage", value: "Disabled" },
        { id: "api_extra_usage", label: "API extra usage", value: "Disabled" },
      ],
    });
  });

  it("orders shorter windows shortest-first, handles null reset times and overages, and ignores empty windows", async () => {
    const report = await fetchUsage(
      ENV_KEY,
      billingEnv(stores, {
        vibe_budget: {
          usage_percentage: 12,
          windows: [
            { name: "week", usage_percentage: 0, resets_at: null },
            { name: "day", usage_percentage: 110 },
            { name: "week", usage_percentage: 95, resets_at: "2026-12-29T23:43:53Z" },
          ],
        },
        api_budget: { usage_percentage: 5, windows: [] },
      }),
    );

    expect(report).toEqual({
      status: "available",
      windows: [
        {
          id: "daily",
          label: "Daily",
          shortLabel: "1d",
          summary: true,
          usedPct: 110,
          remainingPct: 0,
          durationSeconds: 86_400,
          resetsAt: null,
          tone: "danger",
        },
        {
          id: "weekly",
          label: "Weekly",
          shortLabel: "wk",
          summary: true,
          usedPct: 0,
          remainingPct: 100,
          durationSeconds: 7 * 86_400,
          resetsAt: null,
          tone: "ok",
        },
        {
          id: "monthly",
          label: "Monthly",
          shortLabel: "mo",
          summary: true,
          usedPct: 12,
          remainingPct: 88,
          resetsAt: null,
          tone: "ok",
        },
        {
          id: "api_monthly",
          label: "API · Monthly",
          shortLabel: "API",
          summary: true,
          usedPct: 5,
          remainingPct: 95,
          resetsAt: null,
          tone: "ok",
        },
      ],
      details: [],
    });
  });

  it("skips malformed, negative, or unfamiliar windows (including prototype keys) without dropping the rest", async () => {
    const report = await fetchUsage(
      ENV_KEY,
      billingEnv(stores, {
        vibe_budget: {
          usage_percentage: 10,
          windows: [
            { name: "week", usage_percentage: null },
            { name: "week", usage_percentage: -5 },
            { name: "week", usage_percentage: 20, resets_at: "not-a-date" },
            { name: "fortnight", usage_percentage: 30 },
            { name: "toString", usage_percentage: 50 },
            { name: "constructor", usage_percentage: 60 },
            "week",
            { name: "day", usage_percentage: 40 },
          ],
        },
        api_budget: { usage_percentage: 5, windows: "week" },
      }),
    );

    expect(report).toEqual({
      status: "available",
      windows: [
        {
          id: "daily",
          label: "Daily",
          shortLabel: "1d",
          summary: true,
          usedPct: 40,
          remainingPct: 60,
          durationSeconds: 86_400,
          resetsAt: null,
          tone: "ok",
        },
        {
          id: "monthly",
          label: "Monthly",
          shortLabel: "mo",
          summary: true,
          usedPct: 10,
          remainingPct: 90,
          resetsAt: null,
          tone: "ok",
        },
        {
          id: "api_monthly",
          label: "API · Monthly",
          shortLabel: "API",
          summary: true,
          usedPct: 5,
          remainingPct: 95,
          resetsAt: null,
          tone: "ok",
        },
      ],
      details: [],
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
        orgId: null,
        workspaceId: null,
      },
    ]);
    expect(JSON.stringify(report)).not.toContain("synthetic-billing-key");
  });
});
