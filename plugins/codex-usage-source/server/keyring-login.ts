/**
 * A Codex login kept outside `auth.json`, such as in the OS keyring. Only Codex can read it, so its
 * account and limits come from a short-lived `codex app-server`.
 */
import { createInterface } from "node:readline";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { z } from "zod";

export interface CodexLaunch {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

export interface KeyringAccount {
  key: string;
  label?: string;
}

/** The limits Codex reported, in the shape of its usage API, or why it could not read them. */
export type KeyringUsage = { usage: unknown } | { error: string };

export type KeyringReading = KeyringAccount & KeyringUsage;

export interface CodexKeyringLogins {
  /**
   * The account signed in under `codexHome`, or null. A recent answer is reused and carries no
   * limits; `offline` never starts Codex.
   */
  find(
    codexHome: string,
    launch: CodexLaunch,
    options: { offline: boolean },
  ): Promise<KeyringAccount | KeyringReading | null>;
  /** Reads the account and its limits now. */
  read(codexHome: string): Promise<KeyringReading>;
}

const ACCOUNT_TTL_MS = 5 * 60_000;
// Short, so signing in shows up on the next look.
const SIGNED_OUT_TTL_MS = 60_000;
const TIMEOUT_MS = 15_000;
const KILL_AFTER_MS = 2_000;

export function createCodexKeyringLogins({
  now = Date.now,
  timeoutMs = TIMEOUT_MS,
}: { now?: () => number; timeoutMs?: number } = {}): CodexKeyringLogins {
  const homes = new Map<
    string,
    {
      launch: CodexLaunch;
      account?: KeyringAccount | null;
      at: number;
      reading?: Promise<KeyringReading | null>;
    }
  >();

  function read(codexHome: string, launch: CodexLaunch): Promise<KeyringReading | null> {
    const home = homes.get(codexHome) ?? { launch, at: 0 };
    home.launch = launch;
    homes.set(codexHome, home);
    home.reading ??= readFromAppServer(codexHome, launch, timeoutMs)
      .then((reading) => {
        home.account = reading && {
          key: reading.key,
          ...(reading.label ? { label: reading.label } : {}),
        };
        return reading;
      })
      .finally(() => {
        home.at = now();
        home.reading = undefined;
      });
    return home.reading;
  }

  return {
    async find(codexHome, launch, { offline }) {
      const home = homes.get(codexHome);
      if (offline) return home?.account ?? null;
      if (home?.account !== undefined && !home.reading) {
        const ttl = home.account ? ACCOUNT_TTL_MS : SIGNED_OUT_TTL_MS;
        if (now() - home.at < ttl) return home.account;
      }
      try {
        return await read(codexHome, launch);
      } catch (error) {
        console.warn("Could not ask Codex for its login:", (error as Error).message);
        // A failed read is not a sign-out: keep the account, and leave its limits to `fetch`.
        const failed = homes.get(codexHome)!;
        failed.account ??= null;
        return failed.account;
      }
    },

    async read(codexHome) {
      const launch = homes.get(codexHome)?.launch ?? {
        command: "codex",
        args: [],
        env: { ...process.env, CODEX_HOME: codexHome },
      };
      const reading = await read(codexHome, launch);
      if (!reading) throw new Error("Codex is no longer signed in with ChatGPT");
      return reading;
    },
  };
}

const AccountSchema = z.object({
  account: z.object({ type: z.string(), email: z.string().nullish() }).nullish(),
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

function toApiWindow(window: z.infer<typeof WindowSchema>) {
  if (!window) return null;
  return {
    used_percent: window.usedPercent,
    reset_at: window.resetsAt ?? undefined,
    limit_window_seconds:
      window.windowDurationMins == null ? undefined : window.windowDurationMins * 60,
  };
}

function toApiRateLimit(snapshot: z.infer<typeof SnapshotSchema>) {
  return {
    primary_window: toApiWindow(snapshot.primary),
    secondary_window: toApiWindow(snapshot.secondary),
  };
}

function toApiUsage({ rateLimits, rateLimitsByLimitId }: z.infer<typeof RateLimitsSchema>) {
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
  codexHome: string,
  launch: CodexLaunch,
  timeoutMs: number,
): Promise<KeyringReading | null> {
  return withAppServer(launch, timeoutMs, async (request) => {
    const { account, workspaceRouting } = AccountSchema.parse(
      await request("account/read", { refreshToken: false }),
    );
    // An API key or cloud provider has no subscription limits.
    if (account?.type !== "chatgpt") return null;
    let accountId = workspaceRouting?.chatgptAccountId;
    let result: KeyringUsage;
    try {
      const limits = RateLimitsSchema.parse(await request("account/rateLimits/read"));
      accountId = limits.accountId ?? accountId;
      result = { usage: toApiUsage(limits) };
    } catch (error) {
      result = { error: (error as Error).message };
    }
    const label = account.email ?? undefined;
    return {
      key: accountId ?? hashAccountKey(label ?? codexHome),
      ...(label ? { label } : {}),
      ...result,
    };
  });
}

/** One conversation with `codex app-server`, which is stopped however the conversation ends. */
async function withAppServer<T>(
  launch: CodexLaunch,
  timeoutMs: number,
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
  const timer = setTimeout(
    () => fail(new Error("Codex app-server did not answer in time")),
    timeoutMs,
  );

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
    clearTimeout(timer);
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
