import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { z } from "zod";
import type { UsageInput } from "../shared/input.js";

/** Account (access point) definition for the single Kimi Code provider. */
export interface KimiAccount {
  /** Short account key used in the model id suffix, e.g. `a` / `b`. */
  key: string;
  /** Human label shown next to the model row and on the usage card. */
  label?: string;
  /** Absolute CLI home directory for this account. */
  home: string;
  /** Explicit name supplied by the existing account table. */
  displayName?: string;
}

export interface ResolvedKimiAccount extends KimiAccount {
  /** Stable usage key, so rotating a token never creates a new usage card. */
  usageKey: string;
  input: UsageInput;
  userId?: string;
}

export interface KimiBaseModel {
  /** Native model id the `kimi` CLI understands, e.g. `kimi-code/k3.1-pro`. */
  id: string;
  /** Display label for the model. */
  label: string;
}

/** A = default local home; B = second isolated home. */
export const KIMI_ACCOUNTS: readonly KimiAccount[] = [
  { key: "a", label: "Kimi A", home: join(homedir(), ".kimi-code") },
  { key: "b", label: "Kimi B", home: join(homedir(), ".kimi-code-b") },
];

/** Base models advertised under every account. */
export const KIMI_BASE_MODELS: readonly KimiBaseModel[] = [
  { id: "kimi-code/k3", label: "K3" },
  { id: "kimi-code/k3.1-pro", label: "K3.1 Pro" },
  { id: "kimi-code/k3.1-pro-highspeed", label: "K3.1 Pro Highspeed" },
];

/** Account used when a model id carries no (or an unknown) account suffix. */
export const DEFAULT_ACCOUNT_KEY = "a";

export const KIMI_CODE_BASE_URL = "https://api.kimi.com/coding/v1";

// The Kimi CLI's official deployments. A login writes its token to a credential
// slot derived from the deployment, so a global (.ai) login never touches
// kimi-code.json. Mirrors resolveKimiCodeOAuthKey in the Kimi CLI.
const KIMI_CODE_DEPLOYMENTS = [
  { oauthHost: "https://auth.kimi.com", baseUrl: KIMI_CODE_BASE_URL },
  { oauthHost: "https://auth.kimi.ai", baseUrl: "https://api.kimi.ai/coding/v1" },
];

const ApiNumberSchema = z.coerce.number().finite();
const KimiAuthSchema = z
  .object({
    access_token: z.string().nullish(),
    refresh_token: z.string().nullish(),
    expires_at: ApiNumberSchema.nullish(),
    expires_in: ApiNumberSchema.nullish(),
    scope: z.string().nullish(),
    token_type: z.string().nullish(),
  })
  .passthrough();

type KimiAuth = z.infer<typeof KimiAuthSchema>;
export type KimiCredentials = KimiAuth & { access_token: string };

const KimiProfileSchema = z.object({
  user_id: z.string().nullish(),
  nickname: z.string().nullish(),
  username: z.string().nullish(),
});
type KimiProfile = z.infer<typeof KimiProfileSchema>;

interface HomeCredentials {
  input: UsageInput;
  accessToken: string;
  expiresAt: number;
}

export interface ResolveKimiAccountsOptions {
  env: NodeJS.ProcessEnv;
  home?: string;
  includeSiblings?: boolean;
  single?: boolean;
  fetchApi?: typeof fetch;
  configuredAccounts?: readonly KimiAccount[];
}

function credentialSlot(deployment: { oauthHost: string; baseUrl: string }): string {
  if (deployment.baseUrl === KIMI_CODE_BASE_URL) return "kimi-code";
  const hash = createHash("sha256").update(JSON.stringify(deployment)).digest("hex");
  return `kimi-code-env-${hash.slice(0, 16)}`;
}

export async function readKimiCredentials(input: UsageInput): Promise<KimiCredentials | undefined> {
  if (input.store === "env") {
    const token = process.env[input.locator];
    return token ? { access_token: token } : undefined;
  }
  try {
    const credentials = KimiAuthSchema.parse(JSON.parse(await fs.readFile(input.locator, "utf8")));
    return credentials.access_token
      ? { ...credentials, access_token: credentials.access_token }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A login to another deployment leaves the old slot behind with a dead token, so
 * within a home prefer the latest expiry.
 */
async function credentialsForHome(candidateHome: string): Promise<HomeCredentials | undefined> {
  let found: HomeCredentials | undefined;
  for (const deployment of KIMI_CODE_DEPLOYMENTS) {
    const input: UsageInput = {
      store: "file",
      locator: join(candidateHome, "credentials", `${credentialSlot(deployment)}.json`),
      baseUrl: deployment.baseUrl,
    };
    const credentials = await readKimiCredentials(input);
    if (!credentials) continue;
    const expiresAt = credentials.expires_at ?? Number.POSITIVE_INFINITY;
    if (!found || expiresAt > found.expiresAt) {
      found = { input, accessToken: credentials.access_token, expiresAt };
    }
  }
  return found;
}

const SIBLING_HOME_PATTERN = /^\.kimi-code-.+$/;

async function siblingHomes(primaryHome: string): Promise<string[]> {
  const parent = dirname(primaryHome);
  let entries;
  try {
    entries = await fs.readdir(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  const homes: string[] = [];
  for (const name of entries
    .filter((entry) => entry.isDirectory() && SIBLING_HOME_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort()) {
    const candidateHome = join(parent, name);
    if (await credentialsForHome(candidateHome)) homes.push(candidateHome);
  }
  return homes;
}

/**
 * KIMI_CODE_HOMES wins when set; otherwise the configured home, its sibling
 * logins, and the legacy home. The configured home stays ahead of the legacy
 * fallback, even if that fallback holds a newer token.
 */
async function resolveHomes(
  env: NodeJS.ProcessEnv,
  home: string,
  { includeSiblings }: { includeSiblings: boolean },
): Promise<string[]> {
  const configured = env.KIMI_CODE_HOMES?.split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (configured?.length) return [...new Set(configured)];
  const primaryHome = env.KIMI_CODE_HOME || join(home, ".kimi-code");
  const homes = [primaryHome];
  if (includeSiblings) homes.push(...(await siblingHomes(primaryHome)));
  homes.push(join(home, ".kimi"));
  return [...new Set(homes)];
}

function homeKey(home: string): string {
  return createHash("sha256").update(home).digest("hex").slice(0, 16);
}

function homeLabel(home: string, defaultHome: string): string | undefined {
  if (home === defaultHome) return undefined;
  const name = basename(home).replace(/^\./, "");
  const siblingSuffix = name.match(/^kimi-code-(.+)$/)?.[1];
  return siblingSuffix
    ? `Kimi ${siblingSuffix.length === 1 ? siblingSuffix.toUpperCase() : siblingSuffix}`
    : name;
}

const PROFILE_TTL_MS = 60_000;
const PROFILE_FAILURE_RETRY_MS = 15_000;

interface ProfileRequest {
  request: Promise<KimiProfile | null>;
  refreshAt: number;
}

const profileRequests = new Map<string, ProfileRequest>();
const lastGoodProfiles = new Map<string, KimiProfile>();

async function fetchProfile(
  credentials: HomeCredentials,
  fetchApi: typeof fetch,
): Promise<KimiProfile | null> {
  try {
    const response = await fetchApi(`${credentials.input.baseUrl ?? KIMI_CODE_BASE_URL}/me`, {
      signal: AbortSignal.timeout(8_000),
      headers: {
        Authorization: `Bearer ${credentials.accessToken}`,
        Accept: "application/json",
      },
    });
    if (!response.ok) return null;
    const parsed = KimiProfileSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function profileForHome(
  home: string,
  credentials: HomeCredentials,
  fetchApi: typeof fetch,
): Promise<KimiProfile | null> {
  const tokenHash = createHash("sha256").update(credentials.accessToken).digest("hex");
  const cacheKey = `${home}\0${tokenHash}`;
  const cached = profileRequests.get(cacheKey);
  if (cached && cached.refreshAt > Date.now()) return cached.request;
  const request = fetchProfile(credentials, fetchApi).then((profile) => {
    const hasName = Boolean(firstName(profile?.nickname, profile?.username, profile?.user_id));
    const goodProfile = hasName ? profile : null;
    if (goodProfile) lastGoodProfiles.set(cacheKey, goodProfile);
    const cacheDuration = goodProfile ? PROFILE_TTL_MS : PROFILE_FAILURE_RETRY_MS;
    profileRequests.set(cacheKey, { request, refreshAt: Date.now() + cacheDuration });
    return goodProfile ?? lastGoodProfiles.get(cacheKey) ?? null;
  });
  profileRequests.set(cacheKey, { request, refreshAt: Number.POSITIVE_INFINITY });
  return request;
}

function firstName(...values: Array<string | null | undefined>): string | undefined {
  for (const value of values) {
    const name = value?.trim();
    if (name) return name;
  }
  return undefined;
}

function accountKey(index: number): string {
  return KIMI_ACCOUNTS[index]?.key ?? String.fromCharCode(97 + index);
}

function makeDuplicateLabelsUnique(accounts: ResolvedKimiAccount[]): void {
  const usedLabels = new Map<string, number>();
  for (const account of accounts) {
    if (!account.label) continue;
    const seen = (usedLabels.get(account.label) ?? 0) + 1;
    usedLabels.set(account.label, seen);
    if (seen === 1) continue;
    account.label = account.userId
      ? `${account.label} (${account.userId.slice(-4)})`
      : `${account.label} (${seen})`;
  }
}

export async function resolveKimiAccounts(
  options: ResolveKimiAccountsOptions,
): Promise<ResolvedKimiAccount[]> {
  const {
    env,
    home = homedir(),
    includeSiblings = true,
    single = false,
    fetchApi = fetch,
    configuredAccounts = KIMI_ACCOUNTS,
  } = options;
  const homes = await resolveHomes(env, home, { includeSiblings });
  const defaultHome = env.KIMI_CODE_HOME || join(home, ".kimi-code");
  const accounts: ResolvedKimiAccount[] = [];
  const seenTokens = new Set<string>();
  for (const candidateHome of homes) {
    const credentials = await credentialsForHome(candidateHome);
    if (!credentials) continue;
    // One login may exist under several homes; keep a single account for it.
    const tokenHash = createHash("sha256").update(credentials.accessToken).digest("hex");
    if (seenTokens.has(tokenHash)) continue;
    seenTokens.add(tokenHash);

    const configured = configuredAccounts.find((account) => account.home === candidateHome);
    const profile = await profileForHome(candidateHome, credentials, fetchApi);
    const userId = firstName(profile?.user_id);
    const label = firstName(
      configured?.displayName,
      profile?.nickname,
      profile?.username,
      userId,
      homeLabel(candidateHome, defaultHome),
    );
    accounts.push({
      key: accountKey(accounts.length),
      ...(label ? { label } : {}),
      home: candidateHome,
      usageKey: homeKey(candidateHome),
      input: credentials.input,
      ...(userId ? { userId } : {}),
    });
    if (single) break;
  }
  makeDuplicateLabelsUnique(accounts);
  return accounts;
}

export function accountByKey(
  key: string | undefined,
  accounts: readonly KimiAccount[] = KIMI_ACCOUNTS,
): KimiAccount {
  return accounts.find((account) => account.key === key) ?? accounts[0] ?? KIMI_ACCOUNTS[0];
}

export interface ParsedModelId {
  /** Native base model id without the account suffix. */
  base: string;
  account: KimiAccount;
}

/**
 * Split a plugin model id into its base model and account.
 * Format: `<baseModelId>@<accountKey>`, e.g. `kimi-code/k3.1-pro@b`.
 * A missing or unknown suffix resolves to the default account (A).
 */
export function parseModelId(
  modelId: string | undefined,
  accounts: readonly KimiAccount[] = KIMI_ACCOUNTS,
): ParsedModelId {
  if (!modelId) {
    return { base: "", account: accountByKey(DEFAULT_ACCOUNT_KEY, accounts) };
  }
  const at = modelId.lastIndexOf("@");
  if (at === -1) {
    return { base: modelId, account: accountByKey(DEFAULT_ACCOUNT_KEY, accounts) };
  }
  const base = modelId.slice(0, at);
  const key = modelId.slice(at + 1);
  return { base, account: accountByKey(key, accounts) };
}

/**
 * Build the per-session child-process env. The selected account's
 * `KIMI_CODE_HOME` is overlaid on top of any existing session env; existing
 * vars are preserved. The plugin never mutates `process.env` globally.
 */
export function resolveSessionEnv(config: {
  model?: string;
  env?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const { account } = parseModelId(config.model);
  return { ...config.env, KIMI_CODE_HOME: account.home };
}
