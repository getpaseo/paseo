import {
  opencodeStorePaths,
  piAuthPath,
  readHarness,
  readJson,
  readOpencodeOauth,
  type StoreLookup,
} from "./stores.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  balanceToneFromRemaining,
  hashAccountKey,
  isWrapperLaunch,
  unavailable,
  type UsageAccount,
  type UsageBalance,
  type UsageScope,
  toneFromUsedPct,
  usedPctOf,
  windowFromReportedDuration,
  type UsageReport,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { codexAccountKey, firstNonEmptyId } from "./account-key.js";
import type { CodexUsageInput } from "../shared/input.js";
import type { CodexKeyringLogins, CodexLaunch, KeyringUsage } from "./keyring-login.js";

const authSchema = z.object({
  tokens: z
    .object({
      access_token: z.string().optional(),
      account_id: z.string().optional(),
      id_token: z.string().optional(),
    })
    .optional(),
});
/** Reads numbers and numeric strings; anything else, including null and blank strings, is "not reported", never 0. */
const optionalNumber = z.preprocess(
  (value) =>
    typeof value === "number" || (typeof value === "string" && value.trim() !== "")
      ? value
      : undefined,
  z.coerce.number().finite().optional(),
);
/** For optional extras such as spend amounts: an unreadable value is "not reported", not a failed report. */
const lenientNumber = optionalNumber.catch(undefined);
const windowSchema = z.object({
  used_percent: optionalNumber,
  reset_at: optionalNumber,
  limit_window_seconds: optionalNumber,
});
const rateLimitSchema = z.object({
  primary_window: windowSchema.nullish(),
  secondary_window: windowSchema.nullish(),
});
const spendControlSchema = z.object({
  individual_limit: z
    .object({
      used_percent: optionalNumber,
      remaining_percent: optionalNumber,
      reset_at: optionalNumber,
      unit: z.string().nullish().catch(undefined),
      used: lenientNumber,
      limit: lenientNumber,
      remaining: lenientNumber,
    })
    .nullish(),
});
const responseSchema = z.object({
  plan_type: z.string().optional(),
  email: z.string().optional(),
  rate_limit: rateLimitSchema.nullish(),
  additional_rate_limits: z
    .array(
      z.object({
        limit_name: z.string().optional(),
        metered_feature: z.string().optional(),
        rate_limit: rateLimitSchema.nullish(),
      }),
    )
    .nullish(),
  code_review_rate_limit: rateLimitSchema.nullish(),
  spend_control: spendControlSchema.nullish(),
  credits: z.object({ balance: optionalNumber }).nullish(),
});

/** A usage response before it is read; a keyring reading is converted into it. */
export type CodexUsageResponse = z.input<typeof responseSchema>;

export interface CodexLookup extends StoreLookup {
  /** Reads logins Codex keeps outside `auth.json`; without it only files are read. */
  keyring?: CodexKeyringLogins;
}

/** The login stores a scope reads, and the home the Codex it launches would sign in from. */
interface Routes {
  routes: CodexUsageInput[];
  codexHome?: string;
}

interface Auth {
  token: string;
  accountId?: string;
  idToken?: string;
  expires?: number;
}

export async function discover(
  scope: UsageScope,
  lookup: CodexLookup = {},
): Promise<UsageAccount[]> {
  if (scope.kind === "session")
    lookup = {
      ...lookup,
      env: scope.env,
      home: scope.env.HOME || scope.env.USERPROFILE || homedir(),
    };
  const { routes, codexHome } =
    scope.kind === "global" ? globalRoutes(scope, lookup) : sessionRoutes(scope, lookup);
  const keyring = codexHome ? await keyringAccount(scope, codexHome, lookup) : null;
  const present: UsageAccount[] = keyring ? [keyring] : [];
  for (const input of routes) {
    const auth = await readAuth(input, lookup);
    if (auth) {
      const identity = accountIdentity(auth, input);
      present.push({
        ...identity,
        harness: harnessLabel(input),
        provider: providerId(input.route.store),
        input: { ...input, accountKey: identity.key },
      });
    }
  }
  return present;
}

// `auth.json` is Codex's default store. Without it the login may be in the keyring, which only
// Codex reads.
async function keyringAccount(
  scope: UsageScope,
  codexHome: string,
  { keyring }: CodexLookup,
): Promise<UsageAccount | null> {
  if (!keyring || !existsSync(codexHome) || existsSync(join(codexHome, "auth.json"))) return null;
  const login = await keyring.find(codexHome, keyringLaunch(scope), {
    offline: scope.kind === "session" && scope.offline === true,
  });
  if (!login) return null;
  return {
    key: login.key,
    ...(login.label ? { label: login.label } : {}),
    harness: "Codex",
    provider: "codex",
    input: { route: { store: "codex-app-server", launch: login.launch, accountKey: login.key } },
    ...("usage" in login || "error" in login ? { report: keyringReport(login) } : {}),
  };
}

function keyringLaunch(scope: UsageScope): CodexLaunch {
  // A launch carries the provider's whole env; adding the daemon's back would undo what it unset.
  const env =
    scope.launch?.env ??
    (scope.kind === "session" ? { ...process.env, ...scope.env } : process.env);
  return { command: scope.launch?.command ?? "codex", args: scope.launch?.args ?? [], env };
}

function keyringReport(reading: KeyringUsage): UsageReport {
  if ("error" in reading) return { status: "error", error: reading.error };
  return reportFromUsage(responseSchema.parse(reading.usage));
}

function globalRoutes(scope: Extract<UsageScope, { kind: "global" }>, lookup: StoreLookup): Routes {
  const env = lookup.env ?? process.env;
  const home = lookup.home ?? homedir();
  const codexEnv = scope.launch ? { ...lookup.env, ...scope.launch.env } : env;
  const userHome = scope.launch ? codexEnv.HOME || codexEnv.USERPROFILE || home : home;
  const routes: CodexUsageInput[] = [];
  let codexHome: string | undefined;
  if (!shouldSuppressLocalCodexAuth(codexEnv, scope.launch)) {
    codexHome = codexEnv.CODEX_HOME || join(userHome, ".codex");
    const paths = [join(codexHome, "auth.json"), join(userHome, ".codex", "auth.json")];
    for (const path of new Set(paths)) {
      routes.push({ route: { store: "codex", path } });
    }
  }
  routes.push(...opencodeRoutes(env, home, lookup));
  routes.push({ route: { store: "pi", path: piAuthPath(lookup) } });
  return { routes, codexHome };
}

/**
 * OpenCode v2 stores its logins in a database and leaves the v1 credential file
 * untouched, so a file login can be stale while the database login is current.
 * The database wins whenever it holds an OpenAI login; the file stays the
 * source for v1 installations that have no such database.
 */
function opencodeRoutes(
  env: NodeJS.ProcessEnv,
  home: string,
  lookup: StoreLookup,
): CodexUsageInput[] {
  const { file, database } = opencodeStorePaths(env, home);
  const logins = readOpencodeOauth(database, lookup);
  if (!logins.length) return [{ route: { store: "opencode", path: file } }];
  return logins.map((login) => ({
    route: { store: "opencode-db", path: database, credentialId: login.id },
  }));
}

function sessionRoutes(
  scope: Extract<UsageScope, { kind: "session" }>,
  lookup: StoreLookup,
): Routes {
  const env = scope.env;
  const home = lookup.home ?? homedir();
  if (scope.provider === "codex") {
    const codexEnv = scope.launch ? { ...env, ...scope.launch.env } : env;
    const userHome = scope.launch ? codexEnv.HOME || codexEnv.USERPROFILE || home : home;
    if (shouldSuppressLocalCodexAuth(codexEnv, scope.launch)) return { routes: [] };
    const codexHome = codexEnv.CODEX_HOME || join(userHome, ".codex");
    return {
      routes: [{ route: { store: "codex", path: join(codexHome, "auth.json") } }],
      codexHome,
    };
  }
  if (scope.model && !scope.model.startsWith("openai/")) return { routes: [] };
  if (scope.provider === "pi")
    return { routes: [{ route: { store: "pi", path: piAuthPath(lookup) } }] };
  if (scope.provider === "opencode") return { routes: opencodeRoutes(scope.env, home, lookup) };
  return { routes: [] };
}

function hasNonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export const CODEX_ISOLATING_FLAGS = [
  "-c",
  "--config",
  "-p",
  "--profile",
  "--oss",
  "--local-provider",
  "--remote",
  "--remote-auth-token-env",
  "--startup-sign-out",
] as const;

/**
 * Suppresses reading default local `~/.codex/auth.json` credentials when the provider or session
 * authenticates through `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, a custom `OPENAI_BASE_URL`, or a
 * wrapper/isolated launch. Plain `OPENAI_API_KEY` is intentionally ignored because Codex login does
 * not select an account from `OPENAI_API_KEY` (custom OpenAI-compatible providers only opt into it
 * alongside `OPENAI_BASE_URL`), so exporting `OPENAI_API_KEY` in a shell must not hide a ChatGPT
 * login in `auth.json`. Custom `CODEX_HOME` profiles and harmless flags on the stock CLI binary are
 * unaffected.
 */
function shouldSuppressLocalCodexAuth(
  env: NodeJS.ProcessEnv,
  launch: UsageScope["launch"] | undefined,
): boolean {
  if (
    isWrapperLaunch({
      launch,
      expectedBinary: "codex",
      isolatingFlags: CODEX_ISOLATING_FLAGS,
    })
  )
    return true;
  return (
    hasNonEmpty(env.CODEX_API_KEY) ||
    hasNonEmpty(env.CODEX_ACCESS_TOKEN) ||
    hasNonEmpty(env.OPENAI_BASE_URL)
  );
}

export async function readAuth(
  input: CodexUsageInput,
  lookup: StoreLookup = {},
): Promise<Auth | null> {
  const route = input.route;
  // Codex holds these; there is no token to read.
  if (route.store === "codex-app-server") return null;
  if (route.store === "opencode-db") {
    const login = readOpencodeOauth(route.path, lookup).find(
      (candidate) => candidate.id === route.credentialId,
    );
    return login
      ? { token: login.access, accountId: login.accountId, expires: login.expires }
      : null;
  }
  if (route.store !== "codex") {
    const oauth = await readHarness(route);
    return oauth
      ? { token: oauth.access, accountId: oauth.accountId, expires: oauth.expires }
      : null;
  }
  const auth = authSchema.safeParse(await readJson(route.path));
  if (!auth.success || !auth.data.tokens?.access_token) return null;
  return {
    token: auth.data.tokens.access_token,
    accountId: auth.data.tokens.account_id,
    idToken: auth.data.tokens.id_token,
  };
}

function usageWindows({
  rateLimit,
  scope,
  summary = false,
}: {
  rateLimit: z.infer<typeof rateLimitSchema> | null | undefined;
  scope?: { id: string; label: string };
  summary?: boolean;
}): UsageWindow[] {
  if (!rateLimit) return [];
  return (["primary_window", "secondary_window"] as const).flatMap((slot) => {
    const value = rateLimit[slot];
    if (!value) return [];
    const primary = slot === "primary_window";
    // Codex does not always report a length. A slot is then only an unknown limit,
    // never evidence of a five-hour or weekly period.
    return [
      windowFromReportedDuration({
        durationSeconds: value.limit_window_seconds ?? null,
        unknown: {
          id: primary ? "unknown_primary" : "unknown_secondary",
          label: primary ? "Primary limit" : "Secondary limit",
          shortLabel: "",
        },
        scope,
        summary,
        utilizationPct: value.used_percent,
        resetsAt: value.reset_at != null ? new Date(value.reset_at * 1000).toISOString() : null,
        tone: toneFromUsedPct(value.used_percent),
      }),
    ];
  });
}

function spendBalanceIdentity(
  unit: string | null | undefined,
): Pick<UsageBalance, "id" | "label" | "shortLabel" | "unit"> | null {
  switch (unit?.trim().toLowerCase()) {
    case "credit":
    case "credits":
      return {
        id: "individual_limit_credits",
        label: "Spend credits",
        shortLabel: "spend",
        unit: "credits",
      };
    case "usd":
      return { id: "individual_limit_usd", label: "Spend limit", shortLabel: "spend", unit: "usd" };
    default:
      return null;
  }
}

/**
 * The absolute amounts behind the individual spend limit, which `used_percent` rounds away.
 * Without a recognized unit the numbers cannot be labelled, so no balance is reported. The reset
 * time stays on the `individual_limit` window.
 */
function individualLimitBalance(
  limit: z.infer<typeof spendControlSchema>["individual_limit"],
): UsageBalance | null {
  const spend = spendBalanceIdentity(limit?.unit);
  if (!limit || !spend) return null;
  const { used, limit: cap } = limit;
  const remaining =
    limit.remaining ??
    (used !== undefined && cap !== undefined ? Math.max(0, cap - used) : undefined);
  if (used === undefined && cap === undefined && remaining === undefined) return null;
  return {
    ...spend,
    used,
    remaining,
    limit: cap,
    tone: toneFromUsedPct(usedPctOf(used, cap)),
  };
}

export async function fetchUsage(
  input: CodexUsageInput,
  fetchApi: typeof fetch = fetch,
  lookup: CodexLookup = {},
): Promise<UsageReport> {
  if (input.route.store === "codex-app-server") {
    if (!lookup.keyring) throw new Error("Codex login store cannot be read");
    return keyringReport(await lookup.keyring.read(input.route.launch, input.route.accountKey));
  }
  const auth = await readAuth(input, lookup);
  if (!auth) throw new Error("Codex login store no longer exists");
  if (input.accountKey && accountIdentity(auth, input).key !== input.accountKey)
    throw new Error("This Codex login now belongs to a different account. Refresh the usage list.");
  const refreshedBy = providerId(input.route.store);
  if (auth.expires !== undefined && auth.expires <= (lookup.now ?? Date.now)())
    return unavailable({
      kind: "expired",
      expiresAt: new Date(auth.expires).toISOString(),
      refreshedBy,
    });
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.token}`,
    Accept: "application/json",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
  };
  if (auth.accountId) headers["ChatGPT-Account-Id"] = auth.accountId;
  const response = await fetchApi("https://chatgpt.com/backend-api/wham/usage", {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 401 || response.status === 403)
    return unavailable({ kind: "rejected", status: response.status, refreshedBy });
  if (!response.ok) throw new Error(`Codex usage API returned ${response.status}`);
  const text = await response.text();
  if (text.trim().startsWith("<")) throw new Error("Codex usage API returned HTML");
  return reportFromUsage(responseSchema.parse(JSON.parse(text)));
}

function reportFromUsage(usage: z.infer<typeof responseSchema>): UsageReport {
  const windows = [
    ...usageWindows({ rateLimit: usage.rate_limit, summary: true }),
    ...(usage.additional_rate_limits ?? []).flatMap((limit) => {
      const identity = limit.metered_feature || limit.limit_name;
      if (!identity) return []; // An unnamed limit has no stable quota identity.
      return usageWindows({
        rateLimit: limit.rate_limit,
        scope: {
          id: `limit:${encodeURIComponent(identity)}`,
          label: limit.limit_name || identity,
        },
      });
    }),
    ...(usage.spend_control?.individual_limit
      ? (() => {
          const limit = usage.spend_control.individual_limit;
          const usedPct =
            limit.used_percent ??
            (limit.remaining_percent != null ? 100 - limit.remaining_percent : undefined);
          if (usedPct === undefined) return [];
          return [
            {
              id: "individual_limit",
              label: "Individual spend limit",
              summary: true,
              usedPct,
              remainingPct: limit.remaining_percent ?? Math.max(0, 100 - usedPct),
              resetsAt:
                limit.reset_at != null ? new Date(limit.reset_at * 1000).toISOString() : null,
              tone: toneFromUsedPct(usedPct),
            },
          ];
        })()
      : []),
    ...usageWindows({
      rateLimit: usage.code_review_rate_limit,
      scope: { id: "code_review", label: "Code review" },
    }),
  ];
  const balance = usage.credits?.balance;
  const spendBalance = individualLimitBalance(usage.spend_control?.individual_limit);
  return {
    status: "available",
    planLabel: usage.plan_type,
    windows,
    balances: [
      ...(balance == null
        ? []
        : [
            {
              id: "credits",
              label: "Credits",
              shortLabel: "cr",
              remaining: balance,
              unit: "credits" as const,
              tone: balanceToneFromRemaining(balance),
            },
          ]),
      ...(spendBalance ? [spendBalance] : []),
    ],
    details: [],
  };
}

/** JWT claims are decoded locally; no token or email becomes an account key. */
function jwtClaims(token: string | undefined): Record<string, unknown> | null {
  try {
    const payload = token?.split(".")[1];
    return payload
      ? (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function claimObject(
  claims: Record<string, unknown> | null,
  name: string,
): Record<string, unknown> | null {
  const value = claims?.[name];
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function accountIdentity(auth: Auth, input: CodexUsageInput): { key: string; label?: string } {
  const access = jwtClaims(auth.token);
  const id = jwtClaims(auth.idToken);
  const accessAuth = claimObject(access, "https://api.openai.com/auth");
  const idAuth = claimObject(id, "https://api.openai.com/auth");

  const accountId = firstNonEmptyId([
    auth.accountId,
    accessAuth?.["chatgpt_account_id"],
    access?.["chatgpt_account_id"],
    idAuth?.["chatgpt_account_id"],
    id?.["chatgpt_account_id"],
  ]);
  const userId = firstNonEmptyId([
    accessAuth?.["chatgpt_user_id"],
    accessAuth?.["user_id"],
    idAuth?.["chatgpt_user_id"],
    idAuth?.["user_id"],
    access?.["chatgpt_user_id"],
    id?.["chatgpt_user_id"],
    access?.["sub"],
    id?.["sub"],
  ]);
  const label = firstNonEmptyId([
    claimObject(access, "https://api.openai.com/profile")?.["email"],
    access?.["email"],
    claimObject(id, "https://api.openai.com/profile")?.["email"],
    id?.["email"],
  ]);

  const key = codexAccountKey({ userId, accountId }) ?? hashAccountKey(JSON.stringify(input.route));
  return { key, ...(label ? { label } : {}) };
}

function harnessLabel(input: CodexUsageInput): string {
  const labels = {
    codex: "Codex",
    opencode: "OpenCode",
    "opencode-db": "OpenCode",
    pi: "Pi",
    "codex-app-server": "Codex",
  };
  return labels[input.route.store];
}

/** The canonical provider and CLI behind each credential store. */
function providerId(store: CodexUsageInput["route"]["store"]): string {
  if (store === "codex-app-server") return "codex";
  return store === "opencode-db" ? "opencode" : store;
}
