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
  const script = join(root, "codex");
  await writeFile(script, FAKE_CODEX);
  await chmod(script, 0o755);
  codex = script;
  if (process.platform === "win32") {
    codex = join(root, "codex.cmd");
    await writeFile(codex, '@node "%~dp0codex" %*\r\n');
  }
  await answer(SIGNED_IN);
  time = 0;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function answer(scenario: object) {
  return writeFile(join(root, "scenario.json"), JSON.stringify(scenario));
}

async function starts(): Promise<Array<{ pid: number; args: string[]; home: string }>> {
  const log = await readFile(join(root, "starts.log"), "utf8").catch(() => "");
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

function session(overrides: { offline?: boolean } = {}): UsageScope {
  return {
    kind: "session",
    provider: "codex",
    env: { CODEX_HOME: codexHome, HOME: root },
    launch: {
      command: codex,
      args: [],
      env: { CODEX_HOME: codexHome, HOME: root, PATH: process.env.PATH ?? "" },
    },
    ...overrides,
  };
}

function lookup(options: { timeoutMs?: number } = {}): CodexLookup {
  return { keyring: createCodexKeyringLogins({ now: () => time, ...options }) };
}

test("a login in auth.json is read without starting Codex", async () => {
  await writeFile(
    join(codexHome, "auth.json"),
    JSON.stringify({ tokens: { access_token: "file-token", account_id: "acct-file" } }),
  );

  const accounts = await discover(session(), lookup());

  expect(accounts.map((account) => [account.key, account.input])).toEqual([
    ["acct-file", { route: { store: "codex", path: join(codexHome, "auth.json") } }],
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

test("an app-server that never answers is stopped", async () => {
  await answer({ hang: true });

  expect(await discover(session(), lookup({ timeoutMs: 1_000 }))).toEqual([]);

  const [started] = await starts();
  await expect.poll(() => isRunning(started!.pid), { timeout: 5_000 }).toBe(false);
});

test("a Codex that is not installed shows no account", async () => {
  codex = join(root, "missing", "codex");

  expect(await discover(session(), lookup())).toEqual([]);
});
