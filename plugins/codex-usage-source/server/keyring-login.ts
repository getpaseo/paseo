/**
 * A Codex login kept outside `auth.json`, such as in the OS keyring. Only Codex can read it, so its
 * account and limits come from a short-lived `codex app-server`.
 */
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { codexAccountKey, nonEmptyId } from "./account-key.js";
import type { CodexUsageResponse } from "./usage.js";

/** How to start Codex. The store points it at the home it reads. */
export interface CodexLaunch {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

export interface KeyringAccount {
  key: string;
  label?: string;
}

/** An account, and the launch that reported it. */
export type KeyringLogin = KeyringAccount & { launch: string };

/** The limits Codex reported, in the shape of its usage API, or why it could not read them. */
export type KeyringUsage = { usage: CodexUsageResponse } | { error: string };

export type KeyringReading = KeyringAccount & KeyringUsage;

export interface CodexKeyringLogins {
  /**
   * The account `launch` is signed in to under `codexHome`, or null. A recent answer is reused and
   * carries no limits; `offline` never starts Codex.
   */
  find(
    codexHome: string,
    launch: CodexLaunch,
    options: { offline: boolean },
  ): Promise<KeyringLogin | (KeyringLogin & KeyringUsage) | null>;
  /** Reads the limits of the account `find` reported, from the launch it named. */
  read(launch: string, accountKey: string): Promise<KeyringReading>;
}

/** What `codex app-server` said; it may not name the account when it cannot read its limits. */
type AppServerReading = { userId?: string; accountId?: string; label?: string } & KeyringUsage;

interface KnownAccount extends KeyringAccount {
  userId?: string;
}

type ResolvedKeyringReading = KeyringReading & { userId?: string };

const ACCOUNT_TTL_MS = 5 * 60_000;
// Short, so signing in shows up on the next look.
const SIGNED_OUT_TTL_MS = 60_000;
const TIMEOUT_MS = 15_000;
const KILL_AFTER_MS = 2_000;

interface KnownLaunch {
  codexHome: string;
  launch: CodexLaunch;
  account?: KnownAccount | null;
  at: number;
  reading?: Promise<ResolvedKeyringReading | null>;
}

// The key of an account Codex has not named.
function unnamedKey(label: string | undefined, codexHome: string): string {
  return hashAccountKey(label ?? codexHome);
}

// What selects the Codex that answers. The rest of its environment differs from agent to agent.
function launchId(codexHome: string, { command, args }: CodexLaunch): string {
  return hashAccountKey(JSON.stringify([codexHome, command, args]));
}

function accountKey(
  { userId, accountId, label }: AppServerReading,
  previous: KnownAccount | null | undefined,
  codexHome: string,
): string {
  if (accountId) return codexAccountKey({ userId, accountId })!;
  // Without an account ID (e.g. a limits error), keep the last known key for the same user
  // instead of splitting or downgrading their card.
  if (previous) {
    const sameUser =
      userId !== undefined
        ? previous.userId === userId
        : previous.userId === undefined && previous.label === label;
    if (sameUser) return previous.key;
  }
  return codexAccountKey({ userId }) ?? unnamedKey(label, codexHome);
}

function matchesExpectedAccount(
  reading: ResolvedKeyringReading,
  expected: string,
  codexHome: string,
): boolean {
  if (reading.key === expected) return true;
  // A login first seen without an account ID was listed by its user ID or email; the next list
  // names it with the full seat key once limits succeed.
  if (reading.userId !== undefined && codexAccountKey({ userId: reading.userId }) === expected) {
    return true;
  }
  return unnamedKey(reading.label, codexHome) === expected;
}

function publicAccount(account: KnownAccount): KeyringAccount {
  return { key: account.key, ...(account.label ? { label: account.label } : {}) };
}

function publicReading({ userId: _userId, ...reading }: ResolvedKeyringReading): KeyringReading {
  return reading;
}

export function createCodexKeyringLogins({
  now = Date.now,
  deadline = () => AbortSignal.timeout(TIMEOUT_MS),
}: { now?: () => number; deadline?: () => AbortSignal } = {}): CodexKeyringLogins {
  const launches = new Map<string, KnownLaunch>();

  function read(known: KnownLaunch): Promise<ResolvedKeyringReading | null> {
    known.reading ??= readFromAppServer(known.launch, deadline())
      .then((answer) => {
        if (!answer) {
          known.account = null;
          return null;
        }
        const { accountId: _accountId, userId, ...reading } = answer;
        const key = accountKey(answer, known.account, known.codexHome);
        known.account = {
          key,
          ...(userId ? { userId } : {}),
          ...(reading.label ? { label: reading.label } : {}),
        };
        return { ...reading, key, ...(userId ? { userId } : {}) };
      })
      .finally(() => {
        known.at = now();
        known.reading = undefined;
      });
    return known.reading;
  }

  return {
    async find(codexHome, how, { offline }) {
      const launch = { ...how, env: { ...how.env, CODEX_HOME: codexHome } };
      const id = launchId(codexHome, launch);
      const known: KnownLaunch = launches.get(id) ?? { codexHome, launch, at: 0 };
      known.launch = launch;
      launches.set(id, known);
      const named = (account: KnownAccount | null) =>
        account && { ...publicAccount(account), launch: id };
      if (offline) return named(known.account ?? null);
      if (known.account !== undefined && !known.reading) {
        const ttl = known.account ? ACCOUNT_TTL_MS : SIGNED_OUT_TTL_MS;
        if (now() - known.at < ttl) return named(known.account);
      }
      try {
        const reading = await read(known);
        return reading && { ...publicReading(reading), launch: id };
      } catch (error) {
        console.warn("Could not ask Codex for its login:", (error as Error).message);
        // A failed read is not a sign-out: keep the account, and leave its limits to `fetch`.
        known.account ??= null;
        return named(known.account);
      }
    },

    async read(id, expected) {
      const known = launches.get(id);
      if (!known) throw new Error("Codex launch no longer exists");
      const reading = await read(known);
      if (!reading) throw new Error("Codex is no longer signed in with ChatGPT");
      if (!matchesExpectedAccount(reading, expected, known.codexHome))
        throw new Error("Codex is signed in to another account");
      return publicReading(reading);
    },
  };
}

const AccountSchema = z.object({
  account: z.object({ type: z.string(), email: z.string().nullish() }).nullish(),
  userId: z.string().nullish(),
  workspaceRouting: z.object({ chatgptAccountId: z.string().nullish() }).nullish(),
});

const WindowSchema = z
  .object({
    usedPercent: z.number(),
    windowDurationMins: z.number().nullish(),
    resetsAt: z.number().nullish(),
  })
  .nullish();

const SnapshotSchema = z.object({
  limitId: z.string().nullish(),
  limitName: z.string().nullish(),
  planType: z.string().nullish(),
  primary: WindowSchema,
  secondary: WindowSchema,
  credits: z.object({ balance: z.string().nullish() }).nullish(),
  individualLimit: z
    .object({
      unit: z.string().nullish(),
      limit: z.string().nullish(),
      used: z.string().nullish(),
      remainingPercent: z.number().nullish(),
      resetsAt: z.number().nullish(),
    })
    .nullish(),
});

const RateLimitsSchema = z.object({
  rateLimits: SnapshotSchema,
  rateLimitsByLimitId: z.record(z.string(), SnapshotSchema).nullish(),
  accountId: z.string().nullish(),
});

type ApiRateLimit = NonNullable<CodexUsageResponse["rate_limit"]>;

function toApiWindow(window: z.infer<typeof WindowSchema>): ApiRateLimit["primary_window"] {
  if (!window) return null;
  return {
    used_percent: window.usedPercent,
    reset_at: window.resetsAt ?? undefined,
    limit_window_seconds:
      window.windowDurationMins == null ? undefined : window.windowDurationMins * 60,
  };
}

function toApiRateLimit(snapshot: z.infer<typeof SnapshotSchema>): ApiRateLimit {
  return {
    primary_window: toApiWindow(snapshot.primary),
    secondary_window: toApiWindow(snapshot.secondary),
  };
}

function toApiUsage({
  rateLimits,
  rateLimitsByLimitId,
}: z.infer<typeof RateLimitsSchema>): CodexUsageResponse {
  const limit = rateLimits.individualLimit;
  return {
    plan_type: rateLimits.planType ?? undefined,
    rate_limit: toApiRateLimit(rateLimits),
    additional_rate_limits: Object.entries(rateLimitsByLimitId ?? {})
      .filter(([id]) => id !== (rateLimits.limitId ?? "codex"))
      .map(([id, snapshot]) => ({
        metered_feature: id,
        limit_name: snapshot.limitName ?? undefined,
        rate_limit: toApiRateLimit(snapshot),
      })),
    spend_control: limit
      ? {
          individual_limit: {
            unit: limit.unit,
            used: limit.used,
            limit: limit.limit,
            remaining_percent: limit.remainingPercent ?? undefined,
            reset_at: limit.resetsAt ?? undefined,
          },
        }
      : undefined,
    credits: rateLimits.credits ? { balance: rateLimits.credits.balance } : undefined,
  };
}

type Request = (method: string, params?: unknown) => Promise<unknown>;

async function readFromAppServer(
  launch: CodexLaunch,
  deadline: AbortSignal,
): Promise<AppServerReading | null> {
  return withAppServer(launch, deadline, async (request) => {
    const { account, userId, workspaceRouting } = AccountSchema.parse(
      await request("account/read", { refreshToken: false }),
    );
    // An API key or cloud provider has no subscription limits.
    if (account?.type !== "chatgpt") return null;
    const identity = {
      userId: nonEmptyId(userId),
      accountId: nonEmptyId(workspaceRouting?.chatgptAccountId),
      label: nonEmptyId(account.email),
    };
    try {
      const limits = RateLimitsSchema.parse(await request("account/rateLimits/read"));
      return {
        ...identity,
        accountId: nonEmptyId(limits.accountId) ?? identity.accountId,
        usage: toApiUsage(limits),
      };
    } catch (error) {
      return { ...identity, error: (error as Error).message };
    }
  });
}

/** One conversation with `codex app-server`, which is stopped however the conversation ends. */
async function withAppServer<T>(
  launch: CodexLaunch,
  deadline: AbortSignal,
  converse: (request: Request) => Promise<T>,
): Promise<T> {
  const child = spawnProcess(launch.command, [...launch.args, "app-server"], {
    env: launch.env,
    stdio: "pipe",
  });
  const pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  let failure: Error | undefined;
  let nextId = 1;

  function fail(error: Error): void {
    failure ??= error;
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
  }

  function send(message: object): void {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  const request: Request = (method, params) =>
    new Promise((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });

  child.on("error", fail);
  child.on("exit", (code) => fail(new Error(`Codex app-server exited with code ${code}`)));
  // A process that exits early closes its pipe; the exit reports why.
  child.stdin.on("error", () => {});
  child.stderr.resume();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = parseResponse(line);
    if (!message) return;
    const waiting = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) waiting?.reject(new Error(message.error.message));
    else waiting?.resolve(message.result);
  });
  const giveUp = () => fail(new Error("Codex app-server did not answer in time"));
  deadline.addEventListener("abort", giveUp, { once: true });

  try {
    await request("initialize", {
      clientInfo: {
        name: "codex_app_server_daemon",
        title: "Codex App Server Daemon",
        version: "0.0.0",
      },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    return await converse(request);
  } finally {
    deadline.removeEventListener("abort", giveUp);
    child.stdin.end();
    await terminateProcess(child, "SIGTERM").catch(() => {});
    const kill = setTimeout(() => void terminateProcess(child).catch(() => {}), KILL_AFTER_MS);
    kill.unref();
    child.once("exit", () => clearTimeout(kill));
  }
}

const ResponseSchema = z.object({
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});

/** Notifications and anything that is not a response are ignored. */
function parseResponse(line: string): z.infer<typeof ResponseSchema> | null {
  try {
    const parsed = ResponseSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
