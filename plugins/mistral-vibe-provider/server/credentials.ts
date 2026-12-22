import type { OidcUsageInput, UsageInput } from "../shared/input.js";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { execCommand } from "@getpaseo/plugin/server";
import {
  hashAccountKey,
  isWrapperLaunch,
  type UsageAccount,
  type UsageScope,
} from "@getpaseo/plugin/server/usage";

const API_KEY_ENV = "MISTRAL_API_KEY";
// Vibe stores its API key under this service (never read the legacy `vibe` service on macOS:
// Python keyring pinned it to a Python binary ACL, so `/usr/bin/security -w` triggers a prompt).
const API_KEY_KEYRING_SERVICE = "ai.mistral.vibe";
const OIDC_KEYRING_SERVICE = "ai.mistral.vibe.oidc";
const OIDC_TOKEN_ENTRY = "cli-oidc:v1:tokens";
const OIDC_FALLBACK_ENTRY = "cli-oidc:v1:tokens:fallback";
const OIDC_OVERFLOW_ENTRY = "cli-oidc:v1:tokens:overflow";

const KEYRING_TIMEOUT_MS = 2_000;
const MAX_OIDC_FILE_BYTES = 1_000_000;
const MAX_MECHANISM_FILE_BYTES = 65_536;
const DEFAULT_OIDC_ISSUER = "https://auth.mistral.ai";

const BUILTIN_OIDC_REGISTRATIONS: Readonly<
  Record<string, { readonly clientId: string; readonly audience: string }>
> = {
  "https://auth.mistral.ai": {
    clientId: "829da7e7-628f-4795-829a-8cca609c76d4",
    audience: "https://api.mistral.ai",
  },
  "https://auth.globalaegis.net": {
    clientId: "3484b11e-2029-4a52-b289-dc826fc03c00",
    audience: "https://api.globalaegis.net",
  },
};

const OIDC_DISABLED_VALUES = new Set(["0", "false", "no", "off"]);
const CI_ENV_VARS = [
  "CI",
  "GITHUB_ACTIONS",
  "BUILDKITE",
  "GITLAB_CI",
  "JENKINS_URL",
  "CIRCLECI",
  "TF_BUILD",
] as const;
const FALSY_ENV_VALUES = new Set(["", "0", "false"]);

const AuthMechanismFileSchema = z.object({
  mechanism: z.enum(["oidc", "api_key"]),
  source: z.string().optional(),
  ignore_shell_api_key: z.boolean().optional(),
});

const TokenStoreFileSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), z.string()),
});

const OidcTenantSchema = z.object({
  selection: z.string().default(""),
  organization_id: z.string().min(1),
  workspace_id: z.string().default(""),
});

const OidcTokensSchema = z.object({
  version: z.literal(1),
  issuer: z.string().min(1),
  client_id: z.string().min(1),
  audience: z.string().min(1),
  subject: z.string().min(1),
  access_token: z.string().min(1),
  refresh_token: z.string().nullish(),
  id_token: z.string().min(1),
  expires_at: z.number().finite(),
  id_token_expires_at: z.number().finite().nullish(),
  tenant: OidcTenantSchema.nullish(),
});

export type OidcTokens = z.infer<typeof OidcTokensSchema>;

/** Everything the usage source takes from the machine, so tests can supply synthetic ones. */
export interface UsageEnvironment {
  fetch: typeof fetch;
  platform: NodeJS.Platform;
  /** The daemon process environment variables. */
  variables: Readonly<Record<string, string | undefined>>;
  /** The user's home directory, where Vibe keeps `.vibe` unless `VIBE_HOME` says otherwise. */
  homeDir: string;
  /** Current wall-clock time in milliseconds. */
  now: () => number;
  /** Read a secret stored under `(service, account)` in the OS keyring, when supported on this platform. */
  readKeyring?: (service: string, account: string) => Promise<string | undefined>;
}

export type ReopenedLogin =
  | { kind: "api_key"; apiKey: string }
  | {
      kind: "oidc";
      idToken: string;
      expiresAtMs: number;
      audience: string;
      workspaceId?: string;
      expectedOrgId?: string;
      knownTenant?: { organizationId: string; workspaceId?: string };
    };

export const ACCOUNT_SWITCHED_ERROR =
  "This Mistral Vibe login now belongs to a different account. Refresh the usage list.";

type OidcLookup = Omit<OidcUsageInput, "store" | "subjectKey" | "expectedOrgId">;

interface PersistedAuthMechanism {
  mechanism: "oidc" | "api_key";
  source?: string;
  ignoreShellApiKey: boolean;
}

type ApiKeyInput = Exclude<UsageInput, { store: "oidc" }>;

async function readDarwinKeychain(service: string, account: string): Promise<string | undefined> {
  try {
    // The absolute path, as Vibe uses: a `security` planted on PATH must not see Keychain queries.
    const { stdout } = await execCommand(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { timeout: KEYRING_TIMEOUT_MS },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readLinuxSecretService(
  service: string,
  account: string,
): Promise<string | undefined> {
  try {
    // `secret-tool` reads the same `service` and `username` attributes written by Python keyring.
    const { stdout } = await execCommand(
      "secret-tool",
      ["lookup", "service", service, "username", account],
      { timeout: KEYRING_TIMEOUT_MS },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function selectSystemKeyringReader(platform: NodeJS.Platform): UsageEnvironment["readKeyring"] {
  if (platform === "darwin") return readDarwinKeychain;
  if (platform === "linux") return readLinuxSecretService;
  return undefined;
}

export function createSystemEnvironment(
  platform: NodeJS.Platform = process.platform,
): UsageEnvironment {
  return {
    fetch: (input, init) => fetch(input, init),
    platform,
    variables: process.env,
    homeDir: homedir(),
    now: Date.now,
    readKeyring: selectSystemKeyringReader(platform),
  };
}

export const systemEnvironment: UsageEnvironment = createSystemEnvironment();

function resolveVibeHome(
  variables: Readonly<Record<string, string | undefined>>,
  homeDir: string,
): string {
  const configured = variables["VIBE_HOME"]?.trim();
  if (!configured) return join(homeDir, ".vibe");
  if (configured === "~") return resolve(homeDir);
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return resolve(homeDir, configured.slice(2));
  }
  return resolve(configured);
}

// Vibe reads `$VIBE_HOME/.env` with python-dotenv, so a line here means what it means there:
// optional `export`, quoted or unquoted key and value, ` # comment` tails, and the last assignment
// wins, even an empty one (an empty value is no key).
const DOTENV_LINE =
  /^\s*(?:export\s+)?(?:'([^']+)'|([^=#\s]+))\s*=\s*(?:'((?:\\'|[^'])*)'|"((?:\\"|[^"])*)"|(.*))/;

function parseDotenvValue(content: string, name: string): string | undefined {
  let found: string | undefined;
  for (const line of content.split(/\r\n|\n|\r/)) {
    const match = DOTENV_LINE.exec(line);
    if (!match || (match[1] ?? match[2]) !== name) continue;
    const quoted = match[3] ?? match[4];
    const value =
      quoted !== undefined
        ? quoted.replace(/\\(["'\\])/g, "$1")
        : (match[5] ?? "").replace(/\s+#.*/, "").trimEnd();
    found = value;
  }
  return found || undefined;
}

async function readRegularFileText(
  path: string,
  { maxBytes, allowSymlink = false }: { maxBytes?: number; allowSymlink?: boolean } = {},
): Promise<string | undefined> {
  try {
    // Vibe never reads a FIFO (e.g. a 1Password environment file): opening one blocks.
    const stat = allowSymlink ? await fs.stat(path) : await fs.lstat(path);
    if (!stat.isFile()) return undefined;
    if (maxBytes !== undefined && stat.size > maxBytes) return undefined;
    return await fs.readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

async function readDotenvApiKey(path: string): Promise<string | undefined> {
  const content = await readRegularFileText(path, { allowSymlink: true });
  return content === undefined ? undefined : parseDotenvValue(content, API_KEY_ENV);
}

async function readKeyring(
  env: UsageEnvironment,
  service: string,
  account: string,
  variables: Readonly<Record<string, string | undefined>> = env.variables,
): Promise<string | undefined> {
  if (variables["VIBE_TEST_DISABLE_KEYRING"] === "1") return undefined;
  return env.readKeyring?.(service, account);
}

function isOidcEnabled(variables: Readonly<Record<string, string | undefined>>): boolean {
  const value = variables["VIBE_CLI_OIDC_ENABLED"]?.trim().toLowerCase() ?? "";
  return !OIDC_DISABLED_VALUES.has(value);
}

function isCiEnvironment(variables: Readonly<Record<string, string | undefined>>): boolean {
  return CI_ENV_VARS.some((name) => {
    const value = variables[name];
    return value !== undefined && !FALSY_ENV_VALUES.has(value.trim().toLowerCase());
  });
}

function configuredTokenStore(
  variables: Readonly<Record<string, string | undefined>>,
): "keyring" | "file" | "memory" | "invalid" | undefined {
  const raw = variables["VIBE_TOKEN_STORE"]?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === "keyring" || raw === "file" || raw === "memory") return raw;
  return "invalid";
}

function isValidHttpsOrigin(value: string): boolean {
  if (!value || /\s/.test(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.hostname.length > 0 &&
    parsed.username === "" &&
    parsed.password === "" &&
    (parsed.pathname === "" || parsed.pathname === "/") &&
    parsed.search === "" &&
    parsed.hash === ""
  );
}

function trimmedVar(
  variables: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const value = variables[name]?.trim();
  return value || undefined;
}

function resolveOidcLookup(
  vibeHome: string,
  variables: Readonly<Record<string, string | undefined>>,
): OidcLookup | undefined {
  const tokenStore = configuredTokenStore(variables);
  if (tokenStore === "memory" || tokenStore === "invalid") return undefined;
  const issuer = trimmedVar(variables, "VIBE_CLI_OIDC_ISSUER") ?? DEFAULT_OIDC_ISSUER;
  const registration = BUILTIN_OIDC_REGISTRATIONS[issuer];
  const clientId = trimmedVar(variables, "VIBE_CLI_OIDC_CLIENT_ID") ?? registration?.clientId;
  const audience = trimmedVar(variables, "VIBE_CLI_OIDC_AUDIENCE") ?? registration?.audience;
  if (!isValidHttpsOrigin(issuer) || !clientId || !audience || !isValidHttpsOrigin(audience)) {
    return undefined;
  }
  const organizationId = trimmedVar(variables, "VIBE_CLI_OIDC_ORGANIZATION_ID");
  const workspaceId = trimmedVar(variables, "VIBE_CLI_OIDC_WORKSPACE_ID");
  return {
    vibeHome,
    ...(tokenStore ? { tokenStore } : {}),
    issuer,
    clientId,
    audience,
    ...(organizationId ? { organizationId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

async function readAuthMechanism(vibeHome: string): Promise<PersistedAuthMechanism | undefined> {
  const raw = await readRegularFileText(join(vibeHome, "auth_mechanism.json"), {
    maxBytes: MAX_MECHANISM_FILE_BYTES,
  });
  if (raw === undefined) return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = AuthMechanismFileSchema.safeParse(parsedJson);
  if (!parsed.success) return undefined;
  return {
    mechanism: parsed.data.mechanism,
    source: parsed.data.source,
    ignoreShellApiKey:
      parsed.data.mechanism === "oidc" && parsed.data.ignore_shell_api_key === true,
  };
}

/**
 * Mirrors Vibe 3.2.7 `resolve_cli_auth_mechanism` precedence:
 * 1. `VIBE_AUTH_MECHANISM=api_key` forces API-key mode.
 * 2. An explicit env `MISTRAL_API_KEY` forces API-key mode unless `auth_mechanism.json` holds
 *    an explicit OIDC pin with `ignore_shell_api_key=true` (and OIDC is enabled outside CI).
 * 3. Otherwise a persisted `auth_mechanism.json` choice wins.
 * 4. Without a persisted choice, auto mode prefers OIDC when enabled, else API keys.
 */
async function resolveEffectiveAuthMode(
  variables: Readonly<Record<string, string | undefined>>,
  vibeHome: string,
): Promise<"oidc" | "api_key" | "auto"> {
  if (variables["VIBE_AUTH_MECHANISM"]?.trim().toLowerCase() === "api_key") {
    return "api_key";
  }
  const persisted = await readAuthMechanism(vibeHome);
  const hasEnvKey = Boolean(variables[API_KEY_ENV]?.trim());
  if (hasEnvKey) {
    if (
      !isCiEnvironment(variables) &&
      persisted?.mechanism === "oidc" &&
      persisted.source === "explicit" &&
      persisted.ignoreShellApiKey &&
      isOidcEnabled(variables)
    ) {
      return "oidc";
    }
    return "api_key";
  }
  if (persisted) return persisted.mechanism;
  return "auto";
}

/** Decode macOS `/usr/bin/security -w` hex-encoded output for UTF-8/legacy Keychain items. */
function decodeStoredJson(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) return trimmed;
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(trimmed)) return trimmed;
  try {
    const decoded = Buffer.from(trimmed, "hex").toString("utf8");
    return decoded.startsWith("{") ? decoded : trimmed;
  } catch {
    return trimmed;
  }
}

function parseOidcTokens(raw: string): OidcTokens | undefined {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(decodeStoredJson(raw));
  } catch {
    return undefined;
  }
  const parsed = OidcTokensSchema.safeParse(parsedJson);
  return parsed.success ? parsed.data : undefined;
}

/** Decode JWT payload claims locally; never returns raw tokens. */
function jwtClaims(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function jwtNumericClaim(token: string, name: string): number | undefined {
  const value = jwtClaims(token)?.[name];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function jwtEmail(token: string): string | undefined {
  const value = jwtClaims(token)?.["email"];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function tokensSupersede(candidate: OidcTokens, baseline: OidcTokens): boolean {
  const candidateIat = jwtNumericClaim(candidate.id_token, "iat");
  const baselineIat = jwtNumericClaim(baseline.id_token, "iat");
  if (candidateIat !== undefined && baselineIat !== undefined && candidateIat !== baselineIat) {
    return candidateIat > baselineIat;
  }
  if (candidate.expires_at !== baseline.expires_at) {
    return candidate.expires_at > baseline.expires_at;
  }
  return candidate.tenant != null && baseline.tenant == null;
}

function pickFresher(
  primary: OidcTokens | undefined,
  challenger: OidcTokens | undefined,
): OidcTokens | undefined {
  if (!primary) return challenger;
  if (!challenger) return primary;
  return tokensSupersede(challenger, primary) ? challenger : primary;
}

async function readOidcFileEntries(vibeHome: string): Promise<Record<string, string> | undefined> {
  const raw = await readRegularFileText(join(vibeHome, "oidc_tokens.json"), {
    maxBytes: MAX_OIDC_FILE_BYTES,
  });
  if (raw === undefined) return undefined;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = TokenStoreFileSchema.safeParse(parsedJson);
  return parsed.success ? parsed.data.entries : undefined;
}

function parseMatchingOidcTokens(
  raw: string | undefined,
  lookup: Pick<OidcLookup, "issuer" | "clientId" | "audience">,
): OidcTokens | undefined {
  if (!raw) return undefined;
  const parsed = parseOidcTokens(raw);
  if (!parsed) return undefined;
  return parsed.issuer === lookup.issuer &&
    parsed.client_id === lookup.clientId &&
    parsed.audience === lookup.audience
    ? parsed
    : undefined;
}

async function readOidcTokens(
  lookup: OidcLookup,
  env: UsageEnvironment,
  variables: Readonly<Record<string, string | undefined>> = env.variables,
): Promise<OidcTokens | undefined> {
  if (lookup.tokenStore === "file") {
    const entries = await readOidcFileEntries(lookup.vibeHome);
    return parseMatchingOidcTokens(entries?.[OIDC_TOKEN_ENTRY], lookup);
  }
  if (lookup.tokenStore === "keyring") {
    const raw = await readKeyring(env, OIDC_KEYRING_SERVICE, OIDC_TOKEN_ENTRY, variables);
    return parseMatchingOidcTokens(raw, lookup);
  }

  // Auto mode: consult the platform keyring (macOS Keychain / Linux Secret Service) and
  // `$VIBE_HOME/oidc_tokens.json` fallback/overflow entries using Vibe's recency rules.
  const rawKeyring = await readKeyring(env, OIDC_KEYRING_SERVICE, OIDC_TOKEN_ENTRY, variables);
  const keyringTokens = parseMatchingOidcTokens(rawKeyring, lookup);
  const entries = await readOidcFileEntries(lookup.vibeHome);
  const fallbackTokens = parseMatchingOidcTokens(entries?.[OIDC_FALLBACK_ENTRY], lookup);
  const plainTokens = parseMatchingOidcTokens(entries?.[OIDC_TOKEN_ENTRY], lookup);
  const overflowTokens = parseMatchingOidcTokens(entries?.[OIDC_OVERFLOW_ENTRY], lookup);

  if (env.platform === "darwin") {
    return pickFresher(keyringTokens, fallbackTokens) ?? plainTokens;
  }
  if (env.platform === "linux") {
    if (keyringTokens) {
      return pickFresher(keyringTokens, fallbackTokens);
    }
    // Without a keyring backend, Vibe prefers `:fallback` on ties against plain `cli-oidc:v1:tokens`.
    return pickFresher(fallbackTokens, plainTokens);
  }
  return pickFresher(keyringTokens, pickFresher(overflowTokens, plainTokens)) ?? fallbackTokens;
}

function selectKnownOidcTenant(
  tokens: Pick<OidcTokens, "tenant">,
  overrides: Pick<OidcLookup, "organizationId" | "workspaceId">,
): { organizationId: string; workspaceId?: string } | undefined {
  if (overrides.organizationId) {
    return {
      organizationId: overrides.organizationId,
      ...(overrides.workspaceId ? { workspaceId: overrides.workspaceId } : {}),
    };
  }
  const selection = overrides.workspaceId ?? "";
  if (tokens.tenant && tokens.tenant.selection === selection) {
    return {
      organizationId: tokens.tenant.organization_id,
      ...(tokens.tenant.workspace_id ? { workspaceId: tokens.tenant.workspace_id } : {}),
    };
  }
  return undefined;
}

function oidcIdentityParts(
  tokens: Pick<OidcTokens, "issuer" | "client_id" | "audience" | "subject">,
): readonly [string, string, string, string] {
  return [tokens.issuer, tokens.client_id, tokens.audience, tokens.subject];
}

function oidcSubjectKey(
  tokens: Pick<OidcTokens, "issuer" | "client_id" | "audience" | "subject">,
): string {
  return hashAccountKey(`mistral-vibe:oidc-subject:${JSON.stringify(oidcIdentityParts(tokens))}`);
}

function oidcAccountKey(
  tokens: Pick<OidcTokens, "issuer" | "client_id" | "audience" | "subject">,
  organizationId: string,
  workspaceScope: string,
): string {
  return hashAccountKey(
    `mistral-vibe:oidc:${JSON.stringify([...oidcIdentityParts(tokens), organizationId, workspaceScope])}`,
  );
}

/** Expiration timestamp of the OIDC ID token in epoch milliseconds. */
function oidcIdTokenExpiresAtMs(tokens: OidcTokens): number {
  const expSeconds =
    tokens.id_token_expires_at ?? jwtNumericClaim(tokens.id_token, "exp") ?? tokens.expires_at;
  return expSeconds * 1000;
}

async function readApiKey(
  input: ApiKeyInput,
  env: UsageEnvironment,
  variables: Readonly<Record<string, string | undefined>> = env.variables,
): Promise<string | undefined> {
  if (input.store === "env") return env.variables[API_KEY_ENV] || undefined;
  if (input.store === "keychain") {
    return readKeyring(env, API_KEY_KEYRING_SERVICE, API_KEY_ENV, variables);
  }
  return readDotenvApiKey(input.path);
}

function apiKeyLocator(input: ApiKeyInput): string {
  if (input.store === "env") return API_KEY_ENV;
  if (input.store === "keychain") return API_KEY_KEYRING_SERVICE;
  return input.path;
}

function apiKeyAccount(input: ApiKeyInput): UsageAccount {
  return {
    key: hashAccountKey(`mistral-vibe:${input.store}:${apiKeyLocator(input)}`),
    harness: "Vibe",
    provider: "mistral-vibe",
    input,
  };
}

async function discoverOidcAccount(
  vibeHome: string,
  variables: Readonly<Record<string, string | undefined>>,
  env: UsageEnvironment,
): Promise<UsageAccount | undefined> {
  const lookup = resolveOidcLookup(vibeHome, variables);
  if (!lookup) return undefined;
  const tokens = await readOidcTokens(lookup, env, variables);
  if (!tokens) return undefined;
  const knownTenant = selectKnownOidcTenant(tokens, lookup);
  const organizationId = knownTenant?.organizationId ?? "";
  const workspaceScope = organizationId ? "" : (lookup.workspaceId ?? "");
  const key = oidcAccountKey(tokens, organizationId, workspaceScope);
  const label = jwtEmail(tokens.id_token);
  const input: OidcUsageInput = {
    store: "oidc",
    ...lookup,
    subjectKey: oidcSubjectKey(tokens),
    ...(knownTenant ? { expectedOrgId: knownTenant.organizationId } : {}),
  };
  return {
    key,
    ...(label ? { label } : {}),
    harness: "Vibe",
    provider: "mistral-vibe",
    input,
  };
}

async function discoverApiKeyAccount(
  vibeHome: string,
  variables: Readonly<Record<string, string | undefined>>,
  env: UsageEnvironment,
): Promise<UsageAccount | undefined> {
  const effectiveEnvKey = variables[API_KEY_ENV] || undefined;
  if (effectiveEnvKey) {
    // Only reference `{ store: "env" }` when the daemon environment holds this same key.
    // A launch- or session-only `MISTRAL_API_KEY` cannot be placed in `input`, and falling
    // through to local files or Keychain would report the wrong account.
    if (env.variables[API_KEY_ENV] === effectiveEnvKey) {
      return apiKeyAccount({ store: "env" });
    }
    return undefined;
  }

  const candidates: ApiKeyInput[] = [
    { store: "dotenv", path: join(vibeHome, ".env") },
    { store: "keychain" },
  ];
  for (const input of candidates) {
    if (await readApiKey(input, env, variables)) {
      return apiKeyAccount(input);
    }
  }
  return undefined;
}

function scopedVariables(
  scope: UsageScope,
  env: UsageEnvironment,
): { variables: Readonly<Record<string, string | undefined>>; homeDir: string } {
  const base = scope.kind === "session" ? scope.env : env.variables;
  const variables = scope.launch ? { ...base, ...scope.launch.env } : base;
  const homeDir =
    scope.kind === "session" || scope.launch
      ? variables["HOME"] || variables["USERPROFILE"] || env.homeDir
      : env.homeDir;
  return { variables, homeDir };
}

/**
 * Selects the active Mistral Vibe login (OIDC auth account or API key) for `scope`,
 * owning Vibe 3.2.7's auth-mechanism precedence and cross-platform storage layout.
 */
export async function discoverActiveLogin(
  scope: UsageScope,
  env: UsageEnvironment,
): Promise<UsageAccount | undefined> {
  if (scope.kind === "session" && scope.provider !== "mistral-vibe") return undefined;
  if (isWrapperLaunch({ launch: scope.launch, expectedBinary: "vibe-acp" })) return undefined;

  const { variables, homeDir } = scopedVariables(scope, env);
  const vibeHome = resolveVibeHome(variables, homeDir);
  const mode = await resolveEffectiveAuthMode(variables, vibeHome);

  if (mode === "oidc") {
    return discoverOidcAccount(vibeHome, variables, env);
  }
  if (mode === "api_key") {
    return discoverApiKeyAccount(vibeHome, variables, env);
  }

  // Auto mode (no persisted auth_mechanism.json and no env MISTRAL_API_KEY):
  // when OIDC is enabled (default in Vibe 3.2.7), a stored OIDC session wins over
  // legacy API keys; when disabled, durable API keys win and an existing OIDC session
  // still resolves as a rollback safeguard.
  if (isOidcEnabled(variables)) {
    return (
      (await discoverOidcAccount(vibeHome, variables, env)) ??
      (await discoverApiKeyAccount(vibeHome, variables, env))
    );
  }

  return (
    (await discoverApiKeyAccount(vibeHome, variables, env)) ??
    (await discoverOidcAccount(vibeHome, variables, env))
  );
}

/**
 * Reopens a previously discovered login locator using the same credential readers, verifying
 * OIDC subject identity at the boundary and returning only the token/metadata billing needs.
 */
export async function reopenLogin(
  input: UsageInput,
  env: UsageEnvironment,
): Promise<ReopenedLogin | undefined> {
  if (input.store === "oidc") {
    if (!isValidHttpsOrigin(input.audience)) {
      throw new Error("Mistral Vibe OIDC configuration has an invalid audience URL");
    }
    const tokens = await readOidcTokens(input, env);
    if (!tokens) return undefined;
    if (oidcSubjectKey(tokens) !== input.subjectKey) {
      throw new Error(ACCOUNT_SWITCHED_ERROR);
    }
    const knownTenant = selectKnownOidcTenant(tokens, input);
    return {
      kind: "oidc",
      idToken: tokens.id_token,
      expiresAtMs: oidcIdTokenExpiresAtMs(tokens),
      audience: input.audience,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.expectedOrgId ? { expectedOrgId: input.expectedOrgId } : {}),
      ...(knownTenant ? { knownTenant } : {}),
    };
  }
  const apiKey = await readApiKey(input, env);
  return apiKey ? { kind: "api_key", apiKey } : undefined;
}
