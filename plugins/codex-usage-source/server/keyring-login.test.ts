import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageScope } from "@getpaseo/plugin/server/usage";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createCodexKeyringLogins } from "./keyring-login.js";
import { discover, fetchUsage, type CodexLookup } from "./usage.js";
import { inputSchema } from "../shared/input.js";

// A `codex` that answers the app-server protocol from `scenario.json` and logs each start.
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const scenario = JSON.parse(fs.readFileSync(path.join(__dirname, "scenario.json"), "utf8"));
fs.appendFileSync(
  path.join(__dirname, "starts.log"),
  JSON.stringify({ pid: process.pid, args: process.argv.slice(2), home: process.env.CODEX_HOME }) + "\\n",
);
if (scenario.hang) setInterval(() => {}, 1000);
else
  require("node:readline")
    .createInterface({ input: process.stdin })
    .on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      const answer = scenario[method] ?? { result: {} };
      process.stdout.write(JSON.stringify({ id, ...answer }) + "\\n");
    });
`;

const SIGNED_IN = {
  "account/read": {
    result: { account: { type: "chatgpt", email: "work@example.com", planType: "pro" } },
  },
  "account/rateLimits/read": {
    result: {
      accountId: "acct-work",
      rateLimits: {
        limitId: "codex",
        planType: "pro",
        primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1700000000 },
        secondary: { usedPercent: 95, windowDurationMins: 10080 },
        credits: { balance: "12.5" },
        individualLimit: {
          unit: "credits",
          limit: "100",
          used: "25",
          remainingPercent: 75,
          resetsAt: 1700000000,
        },
      },
      rateLimitsByLimitId: {
        codex: { limitId: "codex", primary: { usedPercent: 30, windowDurationMins: 300 } },
        spark: { limitName: "Spark", primary: { usedPercent: 10, windowDurationMins: 300 } },
      },
    },
  },
};

let root: string;
let codexHome: string;
let codex: string;
let time: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "usage-codex-keyring-"));
  codexHome = join(root, "home");
  await mkdir(codexHome);
  codex = await installCodex(root, SIGNED_IN);
  time = 0;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A `codex` in `folder`, with its own answers and log of starts. */
async function installCodex(folder: string, scenario: object): Promise<string> {
  await mkdir(folder, { recursive: true });
  const script = join(folder, "codex");
  await writeFile(script, FAKE_CODEX);
  await chmod(script, 0o755);
  await answer(scenario, folder);
  if (process.platform !== "win32") return script;
  await writeFile(`${script}.cmd`, '@node "%~dp0codex" %*\r\n');
  return `${script}.cmd`;
}

function answer(scenario: object, folder = root) {
  return writeFile(join(folder, "scenario.json"), JSON.stringify(scenario));
}

async function starts(
  folder = root,
): Promise<Array<{ pid: number; args: string[]; home: string }>> {
  const log = await readFile(join(folder, "starts.log"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return log
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function session({
  command = codex,
  offline,
}: { command?: string; offline?: boolean } = {}): UsageScope {
  return {
    kind: "session",
    provider: "codex",
    env: { CODEX_HOME: codexHome, HOME: root },
    launch: {
      command,
      args: [],
      env: { CODEX_HOME: codexHome, HOME: root, PATH: process.env.PATH ?? "" },
    },
    offline,
  };
}

function lookup(options: { deadline?: () => AbortSignal } = {}): CodexLookup {
  return { keyring: createCodexKeyringLogins({ now: () => time, ...options }) };
}

test("a login in auth.json is read without starting Codex", async () => {
  await writeFile(
    join(codexHome, "auth.json"),
    JSON.stringify({ tokens: { access_token: "file-token", account_id: "acct-file" } }),
  );

  const accounts = await discover(session(), lookup());

  expect(accounts.map((account) => [account.key, account.input])).toEqual([
    [
      "acct-file",
      { route: { store: "codex", path: join(codexHome, "auth.json") }, accountKey: "acct-file" },
    ],
  ]);
  expect(await starts()).toEqual([]);
});

test("without auth.json the account and its limits come from the Codex app-server", async () => {
  const accounts = await discover(session(), lookup());

  expect(accounts).toMatchObject([
    {
      key: "acct-work",
      label: "work@example.com",
      harness: "Codex",
      provider: "codex",
      report: {
        status: "available",
        planLabel: "pro",
        windows: [
          { id: "five_hour", usedPct: 30, resetsAt: "2023-11-14T22:13:20.000Z" },
          { id: "weekly", usedPct: 95 },
          { id: "limit:spark:five_hour", usedPct: 10 },
          { id: "individual_limit", usedPct: 25, remainingPct: 75 },
        ],
        balances: [
          { id: "credits", remaining: 12.5 },
          { id: "individual_limit_credits", used: 25, limit: 100, remaining: 75 },
        ],
      },
    },
  ]);
  expect(await starts()).toMatchObject([{ args: ["app-server"], home: codexHome }]);
  expect(inputSchema.parse(accounts[0]!.input)).toEqual(accounts[0]!.input);
});

test("a known account is not asked for again until its limits are fetched", async () => {
  const codexLookup = lookup();
  const [first] = await discover(session(), codexLookup);
  const [again] = await discover(session(), codexLookup);

  expect(again).toMatchObject({ key: "acct-work" });
  expect(again).not.toHaveProperty("report");
  expect(await starts()).toHaveLength(1);

  const report = await fetchUsage(inputSchema.parse(first!.input), fetch, codexLookup);

  expect(report).toMatchObject({ status: "available", planLabel: "pro" });
  expect(await starts()).toHaveLength(2);
});

test("offline discovery never starts Codex", async () => {
  expect(await discover(session({ offline: true }), lookup())).toEqual([]);
  expect(await starts()).toEqual([]);
});

test("a signed-out Codex shows no account", async () => {
  await answer({ "account/read": { result: { account: null, requiresOpenaiAuth: true } } });

  expect(await discover(session(), lookup())).toEqual([]);
});

test("an account whose limits cannot be read reports the error", async () => {
  await answer({
    ...SIGNED_IN,
    "account/rateLimits/read": { error: { message: "rate limits unavailable" } },
  });

  const [account] = await discover(session(), lookup());

  expect(account).toMatchObject({
    label: "work@example.com",
    report: { status: "error", error: "rate limits unavailable" },
  });
});

test("another account is never reported under the previous one", async () => {
  const codexLookup = lookup();
  const [previous] = await discover(session(), codexLookup);
  await answer({
    ...SIGNED_IN,
    "account/rateLimits/read": {
      result: { ...SIGNED_IN["account/rateLimits/read"].result, accountId: "acct-other" },
    },
  });

  await expect(fetchUsage(inputSchema.parse(previous!.input), fetch, codexLookup)).rejects.toThrow(
    "another account",
  );
  expect(await discover(session(), codexLookup)).toMatchObject([{ key: "acct-other" }]);
});

test("a limits error does not change which account a login is", async () => {
  const codexLookup = lookup();
  const [first] = await discover(session(), codexLookup);
  const input = inputSchema.parse(first!.input);

  await answer({
    ...SIGNED_IN,
    "account/rateLimits/read": { error: { message: "rate limits unavailable" } },
  });
  expect(await fetchUsage(input, fetch, codexLookup)).toEqual({
    status: "error",
    error: "rate limits unavailable",
  });

  await answer(SIGNED_IN);
  expect(await fetchUsage(input, fetch, codexLookup)).toMatchObject({ status: "available" });
});

test("a login first seen without an account ID fetches once its limits can be read", async () => {
  await answer({
    ...SIGNED_IN,
    "account/rateLimits/read": { error: { message: "rate limits unavailable" } },
  });
  const codexLookup = lookup();
  const [first] = await discover(session(), codexLookup);

  await answer(SIGNED_IN);
  const report = await fetchUsage(inputSchema.parse(first!.input), fetch, codexLookup);

  expect(report).toMatchObject({ status: "available" });
  expect(await discover(session(), codexLookup)).toMatchObject([{ key: "acct-work" }]);
});

test("a remembered answer is asked for again once it is old", async () => {
  const codexLookup = lookup();
  await answer({ "account/read": { result: { account: null } } });
  expect(await discover(session(), codexLookup)).toEqual([]);

  await answer(SIGNED_IN);
  time = 59_999;
  expect(await discover(session(), codexLookup)).toEqual([]);
  time = 60_000;
  expect(await discover(session(), codexLookup)).toMatchObject([{ key: "acct-work" }]);

  await answer({ "account/read": { result: { account: null } } });
  time = 359_999;
  expect(await discover(session(), codexLookup)).toMatchObject([{ key: "acct-work" }]);
  time = 360_000;
  expect(await discover(session(), codexLookup)).toEqual([]);
});

test("each Codex launch reports and fetches its own login", async () => {
  const otherFolder = join(root, "other");
  const other = await installCodex(otherFolder, {
    ...SIGNED_IN,
    "account/rateLimits/read": {
      result: { ...SIGNED_IN["account/rateLimits/read"].result, accountId: "acct-other" },
    },
  });
  const codexLookup = lookup();
  const [first] = await discover(session(), codexLookup);

  const [second] = await discover(session({ command: other }), codexLookup);
  const report = await fetchUsage(inputSchema.parse(first!.input), fetch, codexLookup);

  expect(second).toMatchObject({ key: "acct-other" });
  expect(report).toMatchObject({ status: "available" });
  expect(await starts()).toHaveLength(2);
  expect(await starts(otherFolder)).toHaveLength(1);
});

test("a login whose launch is forgotten has to be discovered again", async () => {
  const [account] = await discover(session(), lookup());

  await expect(fetchUsage(inputSchema.parse(account!.input), fetch, lookup())).rejects.toThrow(
    "launch no longer exists",
  );
  expect(await starts()).toHaveLength(1);
});

test("an app-server that never answers is stopped", async () => {
  await answer({ hang: true });
  const deadline = new AbortController();

  const discovery = discover(session(), lookup({ deadline: () => deadline.signal }));
  await expect.poll(starts, { timeout: 10_000 }).toHaveLength(1);
  deadline.abort();

  expect(await discovery).toEqual([]);
  const [started] = await starts();
  await expect.poll(() => isRunning(started!.pid), { timeout: 5_000 }).toBe(false);
});

test("a Codex that is not installed shows no account", async () => {
  codex = join(root, "missing", "codex");

  expect(await discover(session(), lookup())).toEqual([]);
});

test("keyring logins distinguish two user seats sharing the same Business workspace ID", async () => {
  await answer({
    ...SIGNED_IN,
    "account/read": {
      result: {
        account: { type: "chatgpt", email: "alice@company.test", planType: "business" },
        userId: "user-alice",
        workspaceRouting: { chatgptAccountId: "ws-shared" },
      },
    },
    "account/rateLimits/read": {
      result: { ...SIGNED_IN["account/rateLimits/read"].result, accountId: "ws-shared" },
    },
  });
  const otherFolder = join(root, "seat-b");
  const otherCodex = await installCodex(otherFolder, {
    ...SIGNED_IN,
    "account/read": {
      result: {
        account: { type: "chatgpt", email: "bob@company.test", planType: "business" },
        userId: "user-bob",
        workspaceRouting: { chatgptAccountId: "ws-shared" },
      },
    },
    "account/rateLimits/read": {
      result: { ...SIGNED_IN["account/rateLimits/read"].result, accountId: "ws-shared" },
    },
  });

  const codexLookup = lookup();
  const [alice] = await discover(session(), codexLookup);
  const [bob] = await discover(session({ command: otherCodex }), codexLookup);

  expect(alice).toMatchObject({ key: "user-alice.ws-shared", label: "alice@company.test" });
  expect(bob).toMatchObject({ key: "user-bob.ws-shared", label: "bob@company.test" });
});

test("keyring login matches auth.json key for the same Business seat and rejects switching to another seat in the same workspace", async () => {
  await answer({
    ...SIGNED_IN,
    "account/read": {
      result: {
        account: { type: "chatgpt", email: "alice@company.test", planType: "business" },
        userId: "user-alice",
      },
    },
    "account/rateLimits/read": {
      result: { ...SIGNED_IN["account/rateLimits/read"].result, accountId: "ws-shared" },
    },
  });

  const codexLookup = lookup();
  const [keyringAlice] = await discover(session(), codexLookup);

  const fileHome = join(root, "file-home");
  await mkdir(fileHome, { recursive: true });
  const token = `header.${Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "ws-shared",
        chatgpt_user_id: "user-alice",
      },
    }),
  ).toString("base64url")}.signature`;
  await writeFile(
    join(fileHome, "auth.json"),
    JSON.stringify({ tokens: { access_token: token, account_id: "ws-shared" } }),
  );
  const [fileAlice] = await discover(
    {
      kind: "session",
      provider: "codex",
      env: { CODEX_HOME: fileHome, HOME: root },
    },
    codexLookup,
  );
  expect(keyringAlice?.key).toBe("user-alice.ws-shared");
  expect(fileAlice?.key).toBe(keyringAlice?.key);

  // Switch the keyring login to another user seat in the SAME workspace.
  await answer({
    ...SIGNED_IN,
    "account/read": {
      result: {
        account: { type: "chatgpt", email: "bob@company.test", planType: "business" },
        userId: "user-bob",
      },
    },
    "account/rateLimits/read": {
      result: { ...SIGNED_IN["account/rateLimits/read"].result, accountId: "ws-shared" },
    },
  });

  await expect(
    fetchUsage(inputSchema.parse(keyringAlice!.input), fetch, codexLookup),
  ).rejects.toThrow("another account");
  expect(await discover(session(), codexLookup)).toMatchObject([{ key: "user-bob.ws-shared" }]);
});

test("keyring login with userId first seen during a limits error refines cleanly once limits succeed and keeps its full key across later errors", async () => {
  await answer({
    "account/read": {
      result: {
        account: { type: "chatgpt", email: "alice@company.test", planType: "business" },
        userId: "user-alice",
      },
    },
    "account/rateLimits/read": { error: { message: "rate limits unavailable" } },
  });
  const codexLookup = lookup();
  const [first] = await discover(session(), codexLookup);
  expect(first).toMatchObject({ key: "user-alice" });

  // Limits succeed: accountId arrives and refines the key without throwing "another account".
  await answer({
    ...SIGNED_IN,
    "account/read": {
      result: {
        account: { type: "chatgpt", email: "alice@company.test", planType: "business" },
        userId: "user-alice",
      },
    },
    "account/rateLimits/read": {
      result: { ...SIGNED_IN["account/rateLimits/read"].result, accountId: "ws-shared" },
    },
  });
  const refreshed = await fetchUsage(inputSchema.parse(first!.input), fetch, codexLookup);
  expect(refreshed).toMatchObject({ status: "available" });
  const [named] = await discover(session(), codexLookup);
  expect(named).toMatchObject({ key: "user-alice.ws-shared" });

  // A subsequent limits error for the same user keeps the full seat key.
  await answer({
    "account/read": {
      result: {
        account: { type: "chatgpt", email: "alice@company.test", planType: "business" },
        userId: "user-alice",
      },
    },
    "account/rateLimits/read": { error: { message: "temporary outage" } },
  });
  expect(await fetchUsage(inputSchema.parse(named!.input), fetch, codexLookup)).toEqual({
    status: "error",
    error: "temporary outage",
  });
  expect(await discover(session(), codexLookup)).toMatchObject([{ key: "user-alice.ws-shared" }]);

  // If the user switched seats while limits are failing, it is detected as another account.
  await answer({
    "account/read": {
      result: {
        account: { type: "chatgpt", email: "bob@company.test", planType: "business" },
        userId: "user-bob",
      },
    },
    "account/rateLimits/read": { error: { message: "temporary outage" } },
  });
  await expect(fetchUsage(inputSchema.parse(named!.input), fetch, codexLookup)).rejects.toThrow(
    "another account",
  );
});
