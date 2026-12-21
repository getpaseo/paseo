import type { OidcUsageInput } from "../shared/input.js";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { execCommand } from "@getpaseo/plugin/server";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";

export const API_KEY_ENV = "MISTRAL_API_KEY";
// Vibe stores its API key under this service (never read the legacy `vibe` service on macOS:
// Python keyring pinned it to a Python binary ACL, so `/usr/bin/security -w` triggers a prompt).
export const API_KEY_KEYRING_SERVICE = "ai.mistral.vibe";
export const OIDC_KEYRING_SERVICE = "ai.mistral.vibe.oidc";
export const OIDC_TOKEN_ENTRY = "cli-oidc:v1:tokens";
export const OIDC_FALLBACK_ENTRY = "cli-oidc:v1:tokens:fallback";
export const OIDC_OVERFLOW_ENTRY = "cli-oidc:v1:tokens:overflow";

const KEYRING_TIMEOUT_MS = 2_000;
const MAX_CREDENTIAL_FILE_BYTES = 1_000_000;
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

export const OidcTokensSchema = z.object({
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

export interface OidcConfig {
  issuer: string;
  clientId: string;
  audience: string;
  organizationId?: string;
  workspaceId?: string;
}

export interface PersistedAuthMechanism {
  mechanism: "oidc" | "api_key";
  source?: string;
  ignoreShellApiKey: boolean;
}

export type EffectiveAuthMode = "oidc" | "api_key" | "auto";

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
  /** Read a secret stored under `(service, account)` in the OS keyring, if any. */
  readKeyring(service: string, account: string): Promise<string | undefined>;
}

async function readSystemKeyring(
  service: string,
  account: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  if (platform === "darwin") {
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
  if (platform === "linux") {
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
  return undefined;
}

export const systemEnvironment: UsageEnvironment = {
  fetch: (input, init) => fetch(input, init),
  platform: process.platform,
  variables: process.env,
  homeDir: homedir(),
  now: Date.now,
  readKeyring: (service, account) => readSystemKeyring(service, account),
};

export function resolveVibeHome(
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

export function parseDotenvValue(content: string, name: string): string | undefined {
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
  maxBytes: number,
  { allowSymlink = false }: { allowSymlink?: boolean } = {},
): Promise<string | undefined> {
  try {
    // Vibe never reads a FIFO (e.g. a 1Password environment file): opening one blocks.
    const stat = allowSymlink ? await fs.stat(path) : await fs.lstat(path);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    return await fs.readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

export async function readDotenvApiKey(path: string): Promise<string | undefined> {
  const content = await readRegularFileText(path, MAX_CREDENTIAL_FILE_BYTES, {
    allowSymlink: true,
  });
  return content === undefined ? undefined : parseDotenvValue(content, API_KEY_ENV);
}

export async function readKeyringIfSupported(
  env: UsageEnvironment,
  service: string,
  account: string,
  variables: Readonly<Record<string, string | undefined>> = env.variables,
): Promise<string | undefined> {
  if (variables["VIBE_TEST_DISABLE_KEYRING"] === "1") return undefined;
  if (env.platform !== "darwin" && env.platform !== "linux") return undefined;
  return env.readKeyring(service, account);
}

export function isOidcEnabled(variables: Readonly<Record<string, string | undefined>>): boolean {
  const value = variables["VIBE_CLI_OIDC_ENABLED"]?.trim().toLowerCase() ?? "";
  return !OIDC_DISABLED_VALUES.has(value);
}

export function isCiEnvironment(variables: Readonly<Record<string, string | undefined>>): boolean {
  return CI_ENV_VARS.some((name) => {
    const value = variables[name];
    return value !== undefined && !FALSY_ENV_VALUES.has(value.trim().toLowerCase());
  });
}

export function configuredTokenStore(
  variables: Readonly<Record<string, string | undefined>>,
): "keyring" | "file" | "memory" | "invalid" | undefined {
  const raw = variables["VIBE_TOKEN_STORE"]?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === "keyring" || raw === "file" || raw === "memory") return raw;
  return "invalid";
}

export function isValidHttpsOrigin(value: string): boolean {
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

export function resolveOidcConfig(
  variables: Readonly<Record<string, string | undefined>>,
): OidcConfig | undefined {
  const issuer = variables["VIBE_CLI_OIDC_ISSUER"]?.trim() || DEFAULT_OIDC_ISSUER;
  const registration = BUILTIN_OIDC_REGISTRATIONS[issuer];
  const clientId = variables["VIBE_CLI_OIDC_CLIENT_ID"]?.trim() || registration?.clientId || "";
  const audience = variables["VIBE_CLI_OIDC_AUDIENCE"]?.trim() || registration?.audience || "";
  if (!isValidHttpsOrigin(issuer) || !clientId || !isValidHttpsOrigin(audience)) {
    return undefined;
  }
  const organizationId = variables["VIBE_CLI_OIDC_ORGANIZATION_ID"]?.trim() || undefined;
  const workspaceId = variables["VIBE_CLI_OIDC_WORKSPACE_ID"]?.trim() || undefined;
  return {
    issuer,
    clientId,
    audience,
    ...(organizationId ? { organizationId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

export async function readAuthMechanism(
  vibeHome: string,
): Promise<PersistedAuthMechanism | undefined> {
  const raw = await readRegularFileText(
    join(vibeHome, "auth_mechanism.json"),
    MAX_MECHANISM_FILE_BYTES,
  );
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
export async function resolveEffectiveAuthMode(
  variables: Readonly<Record<string, string | undefined>>,
  vibeHome: string,
): Promise<EffectiveAuthMode> {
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
export function decodeStoredJson(raw: string): string {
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

export function parseOidcTokens(raw: string): OidcTokens | undefined {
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
export function jwtClaims(token: string): Record<string, unknown> | undefined {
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

export function jwtIssuedAt(token: string): number | undefined {
  return jwtNumericClaim(token, "iat");
}

export function jwtExpiresAt(token: string): number | undefined {
  return jwtNumericClaim(token, "exp");
}

export function jwtEmail(token: string): string | undefined {
  const value = jwtClaims(token)?.["email"];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function tokensSupersede(candidate: OidcTokens, baseline: OidcTokens): boolean {
  const candidateIat = jwtIssuedAt(candidate.id_token);
  const baselineIat = jwtIssuedAt(baseline.id_token);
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
  const raw = await readRegularFileText(
    join(vibeHome, "oidc_tokens.json"),
    MAX_CREDENTIAL_FILE_BYTES,
  );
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

function matchesLocator(tokens: OidcTokens, locator: OidcUsageInput): boolean {
  return (
    tokens.issuer === locator.issuer &&
    tokens.client_id === locator.clientId &&
    tokens.audience === locator.audience
  );
}

function parseMatchingOidcTokens(
  raw: string | undefined,
  locator: OidcUsageInput,
): OidcTokens | undefined {
  if (!raw) return undefined;
  const parsed = parseOidcTokens(raw);
  return parsed && matchesLocator(parsed, locator) ? parsed : undefined;
}

/**
 * Reads Vibe's active OIDC token bundle for `locator`, matching Vibe 3.2.7's per-OS storage
 * rules (`ai.mistral.vibe.oidc` keyring slot and `$VIBE_HOME/oidc_tokens.json` fallbacks).
 */
export async function readOidcTokens(
  locator: OidcUsageInput,
  env: UsageEnvironment,
  variables: Readonly<Record<string, string | undefined>> = env.variables,
): Promise<OidcTokens | undefined> {
  if (locator.tokenStore === "file") {
    const entries = await readOidcFileEntries(locator.vibeHome);
    return parseMatchingOidcTokens(entries?.[OIDC_TOKEN_ENTRY], locator);
  }
  if (locator.tokenStore === "keyring") {
    const raw = await readKeyringIfSupported(
      env,
      OIDC_KEYRING_SERVICE,
      OIDC_TOKEN_ENTRY,
      variables,
    );
    return parseMatchingOidcTokens(raw, locator);
  }

  // Auto mode: consult the platform keyring (macOS Keychain / Linux Secret Service) and
  // `$VIBE_HOME/oidc_tokens.json` fallback/overflow entries using Vibe's recency rules.
  const rawKeyring = await readKeyringIfSupported(
    env,
    OIDC_KEYRING_SERVICE,
    OIDC_TOKEN_ENTRY,
    variables,
  );
  const keyringTokens = parseMatchingOidcTokens(rawKeyring, locator);
  const entries = await readOidcFileEntries(locator.vibeHome);
  const fallbackTokens = parseMatchingOidcTokens(entries?.[OIDC_FALLBACK_ENTRY], locator);
  const plainTokens = parseMatchingOidcTokens(entries?.[OIDC_TOKEN_ENTRY], locator);
  const overflowTokens = parseMatchingOidcTokens(entries?.[OIDC_OVERFLOW_ENTRY], locator);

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
  return pickFresher(overflowTokens, plainTokens) ?? fallbackTokens;
}

export function matchingStoredTenant(
  tokens: Pick<OidcTokens, "tenant">,
  workspaceId?: string,
): NonNullable<OidcTokens["tenant"]> | undefined {
  const selection = workspaceId ?? "";
  return tokens.tenant && tokens.tenant.selection === selection ? tokens.tenant : undefined;
}

export function oidcSubjectKey(
  tokens: Pick<OidcTokens, "issuer" | "client_id" | "audience" | "subject">,
): string {
  return hashAccountKey(
    `mistral-vibe:oidc-subject:${JSON.stringify([tokens.issuer, tokens.client_id, tokens.audience, tokens.subject])}`,
  );
}

export function oidcAccountKey(
  tokens: Pick<OidcTokens, "issuer" | "client_id" | "audience" | "subject" | "tenant">,
  organizationIdOverride?: string,
  workspaceIdOverride?: string,
): string {
  const organizationId =
    organizationIdOverride ||
    matchingStoredTenant(tokens, workspaceIdOverride)?.organization_id ||
    "";
  const workspaceScope = organizationId ? "" : (workspaceIdOverride ?? "");
  return hashAccountKey(
    `mistral-vibe:oidc:${JSON.stringify([tokens.issuer, tokens.client_id, tokens.audience, tokens.subject, organizationId, workspaceScope])}`,
  );
}

/** Expiration timestamp of the OIDC ID token in epoch milliseconds. */
export function oidcIdTokenExpiresAtMs(tokens: OidcTokens): number {
  const expSeconds =
    tokens.id_token_expires_at ?? jwtExpiresAt(tokens.id_token) ?? tokens.expires_at;
  return expSeconds * 1000;
}
