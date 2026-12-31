import type { UsageInput } from "../shared/input.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  toneFromUsedPct,
  usedPctOf,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageReport,
  type UsageBalance,
  type UsageDetail,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

const ApiNumberSchema = z.coerce.number().finite();
const ApiNullableNumberSchema = z.preprocess(
  (value) => (value == null ? null : value),
  ApiNumberSchema.nullable(),
);
function toIsoStringOrNull(timestampMs: number): string | null {
  const date = new Date(timestampMs);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

// Cursor desktop stores auth in VS Code's ItemTable (state.vscdb). Modern builds store
// `cursorAuth/accessToken` as either a plain JWT or `cursor-safe-storage:v1:` Electron
// safeStorage ciphertext (Cursor 3.27+ with `cursor.storage.authTokenEncryptionAtRest`).
// Older builds kept a JSON blob under `cursorAuthStatus`. Read it with node:sqlite so we
// don't depend on a `sqlite3` CLI, which isn't installed by default on Windows or many
// Linux hosts. `cursor-agent` keeps its own login in the macOS Keychain by default, or in
// a platform-specific `auth.json` file.
const CURSOR_ACCESS_TOKEN_KEY = "cursorAuth/accessToken";
const CURSOR_LEGACY_AUTH_KEY = "cursorAuthStatus";

// Only Cursor itself can decrypt Electron safeStorage values (its Keychain key is
// app-private and reading it would prompt the user), so encrypted values are skipped.
const ENCRYPTED_CURSOR_TOKEN_PREFIX = "cursor-safe-storage:";

// On macOS, cursor-agent stores its login in the Keychain by default (service
// `cursor-access-token`, account `cursor-user`) unless AGENT_CLI_CREDENTIAL_STORE=file.
const CURSOR_KEYCHAIN_SERVICE = "cursor-access-token";
const CURSOR_KEYCHAIN_ACCOUNT = "cursor-user";
const CURSOR_KEYCHAIN_TIMEOUT_MS = 2_000;

const execFileAsync = promisify(execFile);

/** Runs `security` with the given arguments; resolves to trimmed stdout, or null on failure. */
export type SecurityCommandRunner = (args: string[]) => Promise<string | null>;
export type CursorKeychainReader = (service: string) => Promise<string | null>;

export interface CursorCredentialLookup {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  readKeychain?: CursorKeychainReader;
}

async function runSecurityCommand(args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("security", args, {
      timeout: CURSOR_KEYCHAIN_TIMEOUT_MS,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export function readCursorAgentKeychainToken(
  service: string = CURSOR_KEYCHAIN_SERVICE,
  run: SecurityCommandRunner = runSecurityCommand,
): Promise<string | null> {
  return run(["find-generic-password", "-s", service, "-a", CURSOR_KEYCHAIN_ACCOUNT, "-w"]);
}

function usableCursorToken(value: string | null | undefined): string | null {
  const token = value?.trim();
  if (!token || token.startsWith(ENCRYPTED_CURSOR_TOKEN_PREFIX)) return null;
  return token;
}

// @types/node@20 predates the node:sqlite typings; declare the slice we use.
interface CursorStateStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined;
}
interface CursorStateDatabase {
  prepare(sql: string): CursorStateStatement;
  close(): void;
}
interface NodeSqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => CursorStateDatabase;
}

const CursorBillingCycleTimestampSchema = z.preprocess(
  (value) => (typeof value === "string" || typeof value === "number" ? value : null),
  z.union([z.string(), z.number()]).nullable(),
);

const dashboard = "https://api2.cursor.sh/aiserver.v1.DashboardService";
const CursorPlanResponseSchema = z.object({
  planInfo: z.object({ planName: z.string().max(80).trim().toLowerCase() }),
});

const CursorUsageResponseSchema = z.object({
  planUsage: z
    .object({
      totalSpend: ApiNullableNumberSchema,
      includedSpend: ApiNullableNumberSchema,
      bonusSpend: ApiNullableNumberSchema,
      remaining: ApiNullableNumberSchema,
      limit: ApiNullableNumberSchema,
      totalPercentUsed: ApiNullableNumberSchema,
      autoPercentUsed: ApiNullableNumberSchema,
      apiPercentUsed: ApiNullableNumberSchema,
    })
    .nullish(),
  billingCycleStart: CursorBillingCycleTimestampSchema,
  billingCycleEnd: CursorBillingCycleTimestampSchema,
});

const CursorAuthStatusSchema = z.object({
  accessToken: z.string().optional(),
});

type CursorUsageResponse = z.infer<typeof CursorUsageResponseSchema>;

function parseCursorBillingCycleTimestamp(
  value: CursorUsageResponse["billingCycleStart"],
): string | null {
  if (value === null) return null;

  const raw = String(value).trim();
  if (!raw) return null;

  const numeric = Number(raw);
  if (Number.isFinite(numeric)) {
    const timestampMs = Math.abs(numeric) < 10_000_000_000 ? numeric * 1000 : numeric;
    return toIsoStringOrNull(timestampMs);
  }

  return toIsoStringOrNull(new Date(raw).getTime());
}

function centsToDollars(value: number | null): number | null {
  return value === null ? null : value / 100;
}

function readItemTableValue(db: CursorStateDatabase, key: string): string | null {
  const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(key);
  const value = row?.["value"];
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return null;
}

function cursorTokenFromDb(db: CursorStateDatabase): string | null {
  const modern = usableCursorToken(readItemTableValue(db, CURSOR_ACCESS_TOKEN_KEY));
  if (modern) return modern;

  const legacy = readItemTableValue(db, CURSOR_LEGACY_AUTH_KEY);
  if (legacy) {
    try {
      const parsed = CursorAuthStatusSchema.parse(JSON.parse(legacy));
      return usableCursorToken(parsed.accessToken);
    } catch {
      // ignore a malformed legacy blob
    }
  }
  return null;
}

async function readCursorTokenFromSqlite(path: string): Promise<string | null> {
  // Held in a variable so TypeScript skips module resolution: @types/node@20 has no
  // node:sqlite typings yet, while the runtime (Node 22+ / Electron) provides it.
  const sqliteSpecifier: string = "node:sqlite";
  let sqlite: NodeSqliteModule;
  try {
    sqlite = (await import(sqliteSpecifier)) as unknown as NodeSqliteModule;
  } catch {
    return null; // runtime without node:sqlite
  }

  if (!existsSync(path)) return null;
  let db: CursorStateDatabase | undefined;
  try {
    db = new sqlite.DatabaseSync(path, { readOnly: true });
    return cursorTokenFromDb(db);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

async function readCursorTokenFromAuthJson(path: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  try {
    const parsed = CursorAuthStatusSchema.parse(JSON.parse(await readFile(path, "utf8")));
    return usableCursorToken(parsed.accessToken);
  } catch {
    return null;
  }
}

async function readFreePlan(fetchApi: typeof fetch, request: RequestInit) {
  const response = await fetchApi(`${dashboard}/GetPlanInfo`, {
    ...request,
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (response.status !== 200) return undefined;
  const { planInfo } = CursorPlanResponseSchema.parse(await response.json());
  if (planInfo.planName === "free") return "Free";
  if (planInfo.planName === "hobby") return "Hobby";
  return undefined;
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
  lookup: CursorCredentialLookup = {},
): Promise<UsageReport> {
  const token = await readToken(input, lookup);
  if (!token) throw new Error("Cursor login store no longer exists");

  const request = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
    },
    body: "{}",
  };
  // A missing or unreadable plan must not suppress the account's usage report.
  const freePlan = readFreePlan(fetchApi, request).catch(() => undefined);
  const res = await fetchApi(`${dashboard}/GetCurrentPeriodUsage`, {
    ...request,
    signal: AbortSignal.timeout(15_000),
  });

  if (res.status === 401 || res.status === 403)
    return unavailable({ kind: "rejected", status: res.status });
  if (!res.ok) throw new Error(`Cursor usage API returned ${res.status}`);

  const resp = CursorUsageResponseSchema.parse(await res.json());
  const planLabel = await freePlan;
  const billingCycleEnd = parseCursorBillingCycleTimestamp(resp.billingCycleEnd);
  const windows: UsageWindow[] = [];
  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];
  if (resp.planUsage) {
    const totalLabel = planLabel ? "Total (reported aggregate)" : "Total";
    // Total spend includes bonus credits; returned percentages measure quota usage.
    for (const [id, label, usedPct] of [
      ["plan_usage", totalLabel, resp.planUsage.totalPercentUsed],
      ["cursor_usage", "Cursor", resp.planUsage.autoPercentUsed],
      ["third_party_usage", "Third Party", resp.planUsage.apiPercentUsed],
    ] as const) {
      if (usedPct === null) continue;
      if (planLabel && id === "third_party_usage") {
        windows.push(
          windowFromUsedPct({
            id,
            label: "Third Party (unavailable)",
            utilizationPct: null,
            tone: "warning",
          }),
        );
        details.push({
          id: "third-party-reported",
          label: "Third Party (reported)",
          value: `${usedPct}%`,
        });
        continue;
      }
      const shortLabel = planLabel && id === "plan_usage" ? "Total" : undefined;
      windows.push(
        windowFromUsedPct({
          id,
          label,
          shortLabel,
          utilizationPct: usedPct,
          resetsAt: billingCycleEnd,
          summary: id === "plan_usage",
          tone: toneFromUsedPct(usedPct),
        }),
      );
    }
  }
  if (resp.planUsage && windows.length === 0) {
    const totalSpend = centsToDollars(resp.planUsage.totalSpend);
    const remaining = centsToDollars(resp.planUsage.remaining);
    const limit = centsToDollars(resp.planUsage.limit);
    balances.push({
      id: "plan_usage",
      label: "Plan usage",
      // The dollar amounts already say what the balance is.
      shortLabel: "",
      used: totalSpend,
      remaining,
      limit,
      unit: "usd",
      resetsAt: billingCycleEnd,
      tone: toneFromUsedPct(usedPctOf(totalSpend, limit)),
    });
  }

  return {
    status: "available",
    planLabel,
    windows,
    balances,
    details,
  };
}

async function readToken(
  input: UsageInput,
  lookup: CursorCredentialLookup = {},
): Promise<string | undefined> {
  const env = lookup.env ?? process.env;
  switch (input.store) {
    case "env":
      return usableCursorToken(env[input.locator]) ?? undefined;
    case "sqlite":
      return (await readCursorTokenFromSqlite(input.locator)) ?? undefined;
    case "file":
      return (await readCursorTokenFromAuthJson(input.locator)) ?? undefined;
    case "keychain": {
      if (!lookup.readKeychain && (lookup.platform ?? process.platform) !== "darwin") {
        return undefined;
      }
      const readKeychain = lookup.readKeychain ?? readCursorAgentKeychainToken;
      return usableCursorToken(await readKeychain(input.locator)) ?? undefined;
    }
  }
}

const CursorIdentitySchema = z.object({ sub: z.string().min(1) });

function cursorAccount(token: string, input: UsageInput): UsageAccount {
  const parts = token.split(".");
  if (parts.length === 3) {
    try {
      const payload: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
      const identity = CursorIdentitySchema.safeParse(payload);
      if (identity.success) {
        const key = createHash("sha256").update(identity.data.sub).digest("hex");
        return { key: `account-${key}`, input };
      }
    } catch {
      // Non-JWT logins still have a usage card, isolated to their credential store.
    }
  }
  const key = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  return { key: `store-${key}`, input };
}

function globalCandidates(lookup: CursorCredentialLookup): UsageInput[] {
  const platform = lookup.platform ?? process.platform;
  const env = lookup.env ?? process.env;
  const home = lookup.home ?? homedir();
  const appData =
    env.APPDATA || (platform === "win32" ? join(home, "AppData", "Roaming") : undefined);

  const candidates: UsageInput[] = [];
  const seenLocators = new Set<string>();
  const add = (input: UsageInput) => {
    const id = `${input.store}:${input.locator}`;
    if (seenLocators.has(id)) return;
    seenLocators.add(id);
    candidates.push(input);
  };

  for (const locator of ["CURSOR_ACCESS_TOKEN", "CURSOR_TOKEN"]) {
    add({ store: "env", locator });
  }

  if (appData) {
    add({
      store: "sqlite",
      locator: join(appData, "Cursor", "User", "globalStorage", "state.vscdb"),
    });
  }
  add({
    store: "sqlite",
    locator: join(
      home,
      "Library",
      "Application Support",
      "Cursor",
      "User",
      "globalStorage",
      "state.vscdb",
    ),
  });
  if (env.XDG_CONFIG_HOME) {
    add({
      store: "sqlite",
      locator: join(env.XDG_CONFIG_HOME, "Cursor", "User", "globalStorage", "state.vscdb"),
    });
  }
  add({
    store: "sqlite",
    locator: join(home, ".config", "Cursor", "User", "globalStorage", "state.vscdb"),
  });

  if (appData) {
    add({ store: "file", locator: join(appData, "Cursor", "auth.json") });
  }
  if (env.XDG_CONFIG_HOME) {
    add({ store: "file", locator: join(env.XDG_CONFIG_HOME, "cursor", "auth.json") });
  }
  add({ store: "file", locator: join(home, ".config", "cursor", "auth.json") });
  if (platform === "darwin") {
    add({ store: "file", locator: join(home, ".cursor", "auth.json") });
    add({ store: "keychain", locator: CURSOR_KEYCHAIN_SERVICE });
  }

  return candidates;
}

export async function discover(lookup: CursorCredentialLookup = {}): Promise<UsageAccount[]> {
  const accounts: UsageAccount[] = [];
  const seenTokens = new Set<string>();
  for (const input of globalCandidates(lookup)) {
    const token = await readToken(input, lookup);
    if (!token || seenTokens.has(token)) continue;
    seenTokens.add(token);
    accounts.push(cursorAccount(token, input));
  }
  return accounts;
}

// Account identity joins global and session logins without merging different users.
export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
  platform: NodeJS.Platform = process.platform,
  readKeychain: CursorKeychainReader = readCursorAgentKeychainToken,
): Promise<UsageAccount[]> {
  if (scope.provider !== "cursor") return [];
  const cursorEnv = scope.launch ? { ...scope.env, ...scope.launch.env } : scope.env;
  const input = cursorAgentLogin(cursorEnv, platform);
  if (!input) return [];
  const token = await readToken(input, { platform, env: cursorEnv, readKeychain });
  return token ? [cursorAccount(token, input)] : [];
}

// Mirrors cursor-agent's credential store. Env credentials win over the stored login and
// can't be named by an input. AGENT_CLI_CREDENTIAL_STORE picks "file" or "memory"; by
// default macOS keeps the login in the Keychain and other platforms in auth.json.
function cursorAgentLogin(
  env: Record<string, string>,
  platform: NodeJS.Platform,
): UsageInput | null {
  if (env.CURSOR_API_KEY || env.CURSOR_AUTH_TOKEN) return null;
  const store = env.AGENT_CLI_CREDENTIAL_STORE;
  if (store === "memory") return null;
  const home = env.HOME || env.USERPROFILE || homedir();
  if (platform === "darwin") {
    return store === "file"
      ? { store: "file", locator: join(home, ".cursor", "auth.json") }
      : { store: "keychain", locator: CURSOR_KEYCHAIN_SERVICE };
  }
  if (platform === "win32") {
    return {
      store: "file",
      locator: join(env.APPDATA || join(home, "AppData", "Roaming"), "Cursor", "auth.json"),
    };
  }
  return {
    store: "file",
    locator: join(env.XDG_CONFIG_HOME || join(home, ".config"), "cursor", "auth.json"),
  };
}
