import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { Usage } from "./usage.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

it("discovers the resolved account and maps the CLI's quota buckets", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-usage-"));
  directories.push(directory);
  const cli = path.join(directory, "cli.cjs");
  await writeFile(
    cli,
    `
    if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['-p', '/usage', '--output-format', 'json'])) process.exit(2);
    if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== '1') process.exit(3);
    console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.25, reset_time: '2026-11-19T14:25:08Z' },
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.7 },
        { id: 'disabled', name: 'Weekly', window: 'weekly', disabled: true, remaining_fraction: 1 }
      ] }
    ] } } }));
  `,
  );
  const usage = new Usage();
  const launch = {
    command: process.execPath,
    args: [cli, "acp", "--disable-telemetry"],
    env: { HOME: directory },
  };
  const source = usage.registration();
  const accounts = await source.discover({ kind: "global", launch });
  expect(accounts).toHaveLength(1);
  expect(
    await source.discover({
      kind: "session",
      provider: "antigravity",
      env: { HOME: directory },
      launch,
    }),
  ).toEqual(accounts);
  expect(
    await source.discover({
      kind: "session",
      provider: "antigravity",
      env: { HOME: `${directory}-other` },
    }),
  ).toEqual([]);
  expect(
    await source.discover({ kind: "session", provider: "codex", env: { HOME: directory } }),
  ).toEqual([]);
  const otherLaunch = { ...launch, env: { HOME: `${directory}-other` } };
  const other = await source.discover({
    kind: "session",
    provider: "antigravity",
    env: otherLaunch.env,
    launch: otherLaunch,
  });
  expect(other[0]?.key).not.toBe(accounts[0]?.key);
  expect(other[0]?.input).not.toEqual(accounts[0]?.input);
  expect(await source.fetch(accounts[0]!.input)).toMatchObject({
    status: "available",
    windows: [
      {
        id: "gemini-5h",
        label: "Gemini · 5h",
        shortLabel: "5h",
        durationSeconds: 18_000,
        usedPct: 75,
        remainingPct: 25,
        resetsAt: "2026-11-19T14:25:08Z",
      },
      { id: "gemini-weekly", shortLabel: "wk", usedPct: expect.closeTo(30), summary: true },
      {
        id: "disabled",
        label: "Gemini · Weekly · Disabled",
        shortLabel: "wk",
        usedPct: null,
        remainingPct: null,
      },
    ],
  });
});

it("uses compact group and period shorthands when multiple groups are reported", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-usage-"));
  directories.push(directory);
  const cli = path.join(directory, "cli.cjs");
  await writeFile(
    cli,
    `
    console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [
        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9 },
        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.8 }
      ] },
      { name: 'Claude and GPT models', buckets: [
        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 }
      ] }
    ] } } }));
  `,
  );
  const launch = { command: process.execPath, args: [cli, "acp"], env: { HOME: directory } };
  const source = new Usage().registration();
  const [account] = await source.discover({ kind: "global", launch });
  expect(await source.fetch(account!.input)).toMatchObject({
    status: "available",
    windows: [
      { id: "gemini-5h", label: "Gemini · 5h", shortLabel: "Gemini 5h" },
      {
        id: "gemini-weekly",
        label: "Gemini · Weekly",
        shortLabel: "Gemini wk",
        durationSeconds: 604_800,
      },
      { id: "3p-weekly", label: "Claude and GPT · Weekly", shortLabel: "Claude and GPT wk" },
    ],
  });
});

it("surfaces CLI errors instead of reporting a successful quota", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-usage-"));
  directories.push(directory);
  const cli = path.join(directory, "cli.cjs");
  await writeFile(
    cli,
    `console.log(JSON.stringify({ status: 'ERROR', error: 'Authentication required' }));`,
  );
  const usage = new Usage();
  const launch = { command: process.execPath, args: [cli, "acp"], env: { HOME: directory } };
  const source = usage.registration();
  const [account] = await source.discover({ kind: "global", launch });
  await expect(source.fetch(account!.input)).rejects.toThrow("Authentication required");
});

const commandFailure =
  "Antigravity usage command failed or timed out. Check that agy is signed in.";
const eligibilityError =
  "Eligibility check failed: your account is not eligible for Antigravity in your location";
const printError = `console.log(JSON.stringify({ status: 'ERROR', error: '${eligibilityError}' }))`;

it.each([
  ["eligibility error", printError, eligibilityError],
  ["stderr only", "process.stderr.write('authentication token=private')", commandFailure],
  ["invalid JSON", "console.log('invalid')", commandFailure],
  [
    "success JSON",
    "console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }))",
    commandFailure,
  ],
  [
    "timeout after an error",
    `${printError}; process.on('SIGTERM', () => process.exit(1)); setInterval(() => {}, 1000)`,
    commandFailure,
  ],
])("reports a failed CLI with %s", async (_, script, expected) => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-usage-"));
  directories.push(directory);
  const cli = path.join(directory, "cli.cjs");
  await writeFile(cli, `${script}; process.exitCode = 1;`);
  const launch = { command: process.execPath, args: [cli, "acp"], env: { HOME: directory } };
  const source = new Usage({ commandTimeoutMs: 1500 }).registration();
  const [account] = await source.discover({ kind: "global", launch });
  if (!account) throw new Error("Expected a discovered account");
  await expect(source.fetch(account.input)).rejects.toMatchObject({ message: expected });
});

it("is fetched only when the user refreshes, because each fetch refreshes quota on Google's backend", () => {
  expect(new Usage().registration().refresh).toBe("manual");
});

it("maps agy's real /usage output and hides the reset time of an untouched window", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-usage-"));
  directories.push(directory);
  const cli = path.join(directory, "cli.cjs");
  // Captured from agy 1.5.21 `agy -p /usage --output-format json`, descriptions trimmed.
  await writeFile(
    cli,
    `console.log(JSON.stringify({"conversation_id":"","status":"SUCCESS","response":"","duration_seconds":0,"num_turns":0,
      "command":{"name":"usage","data":{"description":"","groups":[
        {"name":"Gemini Models","buckets":[
          {"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.9323641657829285,"reset_time":"2026-12-08T06:03:55Z"},
          {"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.7691792845726013,"reset_time":"2026-12-01T11:03:55Z"}]},
        {"name":"Claude and GPT models","buckets":[
          {"id":"3p-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"},
          {"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]}]}}}));`,
  );
  const launch = { command: process.execPath, args: [cli, "acp"], env: { HOME: directory } };
  const source = new Usage().registration();
  const [account] = await source.discover({ kind: "global", launch });
  expect(await source.fetch(account!.input)).toMatchObject({
    status: "available",
    windows: [
      { id: "gemini-5h", label: "Gemini · 5h", resetsAt: "2026-12-01T11:03:55Z" },
      {
        id: "gemini-weekly",
        label: "Gemini · Weekly",
        usedPct: expect.closeTo(6.76, 2),
        resetsAt: "2026-12-08T06:03:55Z",
      },
      { id: "3p-5h", label: "Claude and GPT · 5h", usedPct: 0, resetsAt: null },
      { id: "3p-weekly", label: "Claude and GPT · Weekly", usedPct: 0, resetsAt: null },
    ],
  });
});

it("reports API key sign-in as having no subscription quota", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-usage-"));
  directories.push(directory);
  const cli = path.join(directory, "cli.cjs");
  await writeFile(
    cli,
    `console.log(JSON.stringify({ status: 'ERROR', error: '/usage is not supported when authenticated with GEMINI_API_KEY' }));`,
  );
  const launch = { command: process.execPath, args: [cli, "acp"], env: { HOME: directory } };
  const source = new Usage().registration();
  const [account] = await source.discover({ kind: "global", launch });
  expect(await source.fetch(account!.input)).toEqual({
    status: "unavailable",
    problem: {
      kind: "no_quota",
      detail:
        "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
    },
  });
});

async function fetchUsage(payload: unknown) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-usage-"));
  directories.push(directory);
  const cli = path.join(directory, "cli.cjs");
  await writeFile(cli, `console.log(JSON.stringify(${JSON.stringify(payload)}));`);
  const launch = { command: process.execPath, args: [cli, "acp"], env: { HOME: directory } };
  const source = new Usage().registration();
  const [account] = await source.discover({ kind: "global", launch });
  if (!account) throw new Error("Expected a discovered account");
  return source.fetch(account.input);
}

function fetchWeeklyUsage(remainingFraction: unknown) {
  const buckets = [
    {
      id: "gemini-weekly",
      name: "Weekly Limit Remaining",
      window: "weekly",
      remaining_fraction: remainingFraction,
      reset_time: "2026-12-27T17:45:50Z",
    },
    {
      id: "gemini-5h",
      name: "Five Hour Limit Remaining",
      window: "5h",
      remaining_fraction: 0.9509783387184143,
      reset_time: "2026-12-25T03:19:24Z",
    },
  ];
  return fetchUsage({
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets }] } },
  });
}

it.each([
  [0, 100, 0],
  [1, 0, 100],
  [1.007751226425171, 0, 100], // gemini-weekly from agy 1.6.4 /usage
  [Number.MAX_VALUE, 0, 100],
])(
  "maps a weekly remaining fraction of %s without affecting the 5h window",
  async (fraction, usedPct, remainingPct) => {
    expect(await fetchWeeklyUsage(fraction)).toMatchObject({
      status: "available",
      windows: [
        { id: "gemini-5h", usedPct: expect.closeTo(4.902), remainingPct: expect.closeTo(95.098) },
        { id: "gemini-weekly", usedPct, remainingPct, resetsAt: "2026-12-27T17:45:50Z" },
      ],
    });
  },
);

it.each([-0.01, "0.5"])("rejects an invalid remaining fraction of %s", async (value) => {
  await expect(fetchWeeklyUsage(value)).rejects.toMatchObject({
    issues: [{ path: ["command", "data", "groups", 0, "buckets", 0, "remaining_fraction"] }],
  });
});

it("reports per-model usage when agy omits window names", async () => {
  const result = await fetchUsage({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "All Models",
            buckets: [
              {
                id: "gemini-4-carbon-medium",
                name: "Gemini 4 Carbon (Medium)",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
              {
                id: "gemini-4-carbon-high",
                name: "Gemini 4 Carbon (High)",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });
  expect(result).toMatchObject({
    status: "available",
    windows: [
      {
        id: "gemini-4-carbon-medium",
        label: "All · Gemini 4 Carbon (Medium)",
        usedPct: 0,
        remainingPct: 100,
        resetsAt: null,
      },
      {
        id: "gemini-4-carbon-high",
        label: "All · Gemini 4 Carbon (High)",
        usedPct: 0,
        remainingPct: 100,
        resetsAt: null,
      },
    ],
  });
  if (result.status !== "available") throw new Error("Expected model usage");
  for (const window of result.windows) {
    expect(window).not.toHaveProperty("durationSeconds");
    expect(window).not.toHaveProperty("summary");
    expect(window).not.toHaveProperty("shortLabel");
  }
});

it("orders windows shortest-first (5h, weekly, monthly, untimed) and preserves ties", async () => {
  const result = await fetchUsage({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "untimed-b", name: "Untimed B", remaining_fraction: 0.9 },
              { id: "monthly", name: "Monthly", window: "monthly", remaining_fraction: 0.8 },
              { id: "weekly-b", name: "Weekly B", window: "weekly", remaining_fraction: 0.7 },
              { id: "untimed-a", name: "Untimed A", remaining_fraction: 0.6 },
              { id: "five-hour", name: "5h", window: "5h", remaining_fraction: 0.5 },
              {
                id: "weekly-a",
                name: "Weekly A",
                window: "weekly",
                disabled: true,
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    },
  });
  expect(result.status).toBe("available");
  if (result.status !== "available") throw new Error("Expected available usage");
  expect(result.windows.map((w) => w.id)).toEqual([
    "five-hour",
    "weekly-b",
    "weekly-a",
    "monthly",
    "untimed-b",
    "untimed-a",
  ]);
  expect(result.windows.map((w) => w.durationSeconds)).toEqual([
    18_000,
    604_800,
    604_800,
    undefined,
    undefined,
    undefined,
  ]);
  expect(result.windows.map((w) => w.summary)).toEqual([
    undefined,
    true,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});
