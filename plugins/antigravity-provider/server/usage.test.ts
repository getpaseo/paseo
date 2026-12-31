import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { inspectAgyLaunch } from "./agy-cli.js";
import { Usage } from "./usage.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

const commandFailure =
  "Antigravity usage command failed or timed out. Check that agy is signed in.";

interface FakeAgyOptions {
  version?: string | { exitCode?: number; stdout?: string; stderr?: string; waitForFile?: string };
  usage?: string;
  printUsage?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  args?: string[];
}

interface RecordedInvocation {
  argv: string[];
  env: Record<string, string | undefined>;
}

async function writeFakeAgyScript(cli: string, capture: string, options: FakeAgyOptions) {
  const versionSpec = options.version ?? "1.6.4";
  const versionExit =
    typeof versionSpec === "string"
      ? `console.log(${JSON.stringify(versionSpec)}); process.exit(0);`
      : `${
          versionSpec.stdout !== undefined
            ? `process.stdout.write(${JSON.stringify(versionSpec.stdout)});`
            : ""
        }${
          versionSpec.stderr !== undefined
            ? `process.stderr.write(${JSON.stringify(versionSpec.stderr)});`
            : ""
        } process.exit(${versionSpec.exitCode ?? 0});`;
  const versionBody =
    typeof versionSpec !== "string" && versionSpec.waitForFile !== undefined
      ? `const gate = ${JSON.stringify(versionSpec.waitForFile)};
         const wait = setInterval(() => {
           if (require("node:fs").existsSync(gate)) {
             clearInterval(wait);
             ${versionExit}
           }
         }, 20);
         return;`
      : versionExit;

  const usageBody =
    options.usage ??
    `console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }));`;
  const printUsageBody = options.printUsage ?? usageBody;

  await writeFile(
    cli,
    `
    const { appendFileSync } = require("node:fs");
    const argv = process.argv.slice(2);
    const autoUpdateEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() === "agy_cli_disable_auto_update"),
    );
    appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ argv, env: autoUpdateEnv }) + "\\n");
    if (argv.includes("--version")) {
      ${versionBody}
    }
    const args = argv.filter((arg) => !/^--(?:gemini_dir|app_data_dir)=/.test(arg));
    if (args[0] === "usage") {
      ${usageBody}
      return;
    }
    if (args[0] === "-p" && args[1] === "/usage") {
      ${printUsageBody}
      return;
    }
    process.stderr.write("unexpected args: " + JSON.stringify(argv) + "\\n");
    process.exit(2);
    `,
  );
}

async function createFakeAgy(options: FakeAgyOptions = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-usage-"));
  directories.push(directory);
  const cli = path.join(directory, "cli.cjs");
  const capture = path.join(directory, "invocations.ndjson");
  await writeFakeAgyScript(cli, capture, options);

  const launch = {
    command: process.execPath,
    args: options.args ?? [cli, "acp"],
    env: { HOME: directory, ...options.env },
  };
  const usage = new Usage(
    options.timeoutMs === undefined ? {} : { commandTimeoutMs: options.timeoutMs },
  );
  const source = usage.registration();

  async function readInvocations(): Promise<RecordedInvocation[]> {
    const { readFile } = await import("node:fs/promises");
    let content: string;
    try {
      content = await readFile(capture, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return content
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RecordedInvocation);
  }

  async function fetch(overrideLaunch = launch) {
    const [account] = await source.discover({ kind: "global", launch: overrideLaunch });
    if (!account) throw new Error("Expected a discovered account");
    return source.fetch(account.input);
  }

  async function replace(nextOptions: FakeAgyOptions) {
    await writeFakeAgyScript(cli, capture, nextOptions);
  }

  return { directory, cli, launch, usage, source, fetch, readInvocations, replace };
}

function usagePayload(payload: unknown): string {
  return `console.log(JSON.stringify(${JSON.stringify(payload)}));`;
}

function weeklyPayload(remainingFraction: unknown) {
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
  return {
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets }] } },
  };
}

it("discovers the resolved account and runs agy usage --output-format json on 1.5.22+", async () => {
  const fake = await createFakeAgy({
    version: "1.5.22",
    usage: usagePayload({
      conversation_id: "",
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.25,
                  reset_time: "2026-11-19T14:25:08Z",
                },
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.7,
                },
                {
                  id: "disabled",
                  name: "Weekly",
                  window: "weekly",
                  disabled: true,
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    }),
  });
  const launch = { ...fake.launch, args: [fake.cli, "acp", "--disable-telemetry"] };
  const accounts = await fake.source.discover({ kind: "global", launch });
  expect(accounts).toHaveLength(1);
  expect(
    await fake.source.discover({
      kind: "session",
      provider: "antigravity",
      env: { HOME: fake.directory },
      launch,
    }),
  ).toEqual(accounts);
  expect(
    await fake.source.discover({
      kind: "session",
      provider: "antigravity",
      env: { HOME: `${fake.directory}-other` },
    }),
  ).toEqual([]);
  expect(
    await fake.source.discover({
      kind: "session",
      provider: "codex",
      env: { HOME: fake.directory },
    }),
  ).toEqual([]);
  const otherLaunch = { ...launch, env: { HOME: `${fake.directory}-other` } };
  const other = await fake.source.discover({
    kind: "session",
    provider: "antigravity",
    env: otherLaunch.env,
    launch: otherLaunch,
  });
  expect(other[0]?.key).not.toBe(accounts[0]?.key);
  expect(other[0]?.input).not.toEqual(accounts[0]?.input);
  expect(await fake.source.fetch(accounts[0]!.input)).toMatchObject({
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
  const invocations = await fake.readInvocations();
  expect(invocations.map((entry) => entry.argv)).toEqual([
    ["--version"],
    ["usage", "--output-format", "json"],
  ]);
  expect(invocations[1]?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
});

it("falls back to -p /usage --output-format json --print-timeout 20s on 1.5.1..1.5.21", async () => {
  const fake = await createFakeAgy({
    version: "1.5.21",
    usage: `process.stderr.write('unexpected subcommand usage\\n'); process.exit(2);`,
    printUsage: usagePayload({
      conversation_id: "",
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.8,
                },
              ],
            },
          ],
        },
      },
    }),
  });
  const result = await fake.fetch();
  expect(result).toMatchObject({
    status: "available",
    windows: [{ id: "gemini-5h", usedPct: expect.closeTo(20), remainingPct: expect.closeTo(80) }],
  });
  const invocations = await fake.readInvocations();
  expect(invocations.map((entry) => entry.argv)).toEqual([
    ["--version"],
    ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"],
  ]);
  expect(invocations[1]?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
});

it('falls back to -p /usage when an unversioned wrapper reports unexpected argument "usage"', async () => {
  const fake = await createFakeAgy({
    version: { exitCode: 1, stderr: "unknown flag --version\n" },
    usage: `process.stderr.write('error: unexpected argument "usage"\\n'); process.exit(2);`,
    printUsage: usagePayload(weeklyPayload(0.5)),
  });
  expect(await fake.fetch()).toMatchObject({
    status: "available",
    windows: [{ id: "gemini-5h" }, { id: "gemini-weekly", usedPct: 50, remainingPct: 50 }],
  });
  const invocations = await fake.readInvocations();
  expect(invocations.map((entry) => entry.argv)).toEqual([
    ["--version"],
    ["usage", "--output-format", "json"],
    ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"],
  ]);
});

it("uses ANTIGRAVITY_HOME for both the version probe and agy usage", async () => {
  const fake = await createFakeAgy({ usage: usagePayload(weeklyPayload(0.5)) });
  const geminiDir = path.join(fake.directory, "work", ".gemini");
  const env = { ...fake.launch.env, ANTIGRAVITY_HOME: path.join(geminiDir, "antigravity-cli") };
  const [account] = await fake.source.discover({
    kind: "session",
    provider: "antigravity",
    env,
    launch: { ...fake.launch, env },
  });
  expect(await fake.source.fetch(account!.input)).toMatchObject({ status: "available" });
  expect((await fake.readInvocations()).map(({ argv }) => argv)).toEqual([
    [`--gemini_dir=${geminiDir}`, "--version"],
    [`--gemini_dir=${geminiDir}`, "usage", "--output-format", "json"],
  ]);
});

it("keeps a custom ANTIGRAVITY_HOME separate on older versions using -p /usage", async () => {
  const fake = await createFakeAgy({
    version: "1.5.21",
    printUsage: usagePayload(weeklyPayload(0.5)),
  });
  const home = path.join(fake.directory, "work", "custom-home");
  const launch = { ...fake.launch, env: { ...fake.launch.env, ANTIGRAVITY_HOME: home } };
  const [personal] = await fake.source.discover({ kind: "global", launch: fake.launch });
  const [work] = await fake.source.discover({ kind: "global", launch });
  expect(work!.key).not.toBe(personal!.key);
  expect(await fake.source.fetch(work!.input)).toMatchObject({ status: "available" });
  const prefix = [`--gemini_dir=${path.dirname(home)}`, "--app_data_dir=custom-home"];
  expect((await fake.readInvocations()).map(({ argv }) => argv)).toEqual([
    [...prefix, "--version"],
    [...prefix, "-p", "/usage", "--output-format", "json", "--print-timeout", "20s"],
  ]);
});

it.each([
  { args: ["--gemini_dir=work", "acp"], prefix: ["--gemini_dir=work"] },
  { args: ["--app_data_dir=preset", "acp"], prefix: ["--app_data_dir=preset"] },
  {
    args: ["acp", "--gemini-dir", "work", "--app-data-dir=profile-a", "--disable-telemetry"],
    prefix: ["--gemini_dir=work", "--app_data_dir=profile-a"],
  },
])(
  "uses explicit directories in $args for the account key and quota command",
  async ({ args, prefix }) => {
    const fake = await createFakeAgy({ usage: usagePayload(weeklyPayload(0.5)) });
    const env = { ...fake.launch.env, ANTIGRAVITY_HOME: path.join(fake.directory, "ignored") };
    const [fromEnv] = await fake.source.discover({
      kind: "global",
      launch: { ...fake.launch, env },
    });
    const [fromPrefix] = await fake.source.discover({
      kind: "global",
      launch: { ...fake.launch, args: [fake.cli, ...prefix, "acp"] },
    });
    const [account] = await fake.source.discover({
      kind: "session",
      provider: "antigravity",
      env,
      launch: { ...fake.launch, args: [fake.cli, ...args], env },
    });
    expect(account!.key).not.toBe(fromEnv!.key);
    expect(account!.key).toBe(fromPrefix!.key);
    expect(await fake.source.fetch(account!.input)).toMatchObject({ status: "available" });
    expect((await fake.readInvocations()).map(({ argv }) => argv)).toEqual([
      [...prefix, "--version"],
      [...prefix, "usage", "--output-format", "json"],
    ]);
  },
);

it("preserves an explicit AGY_CLI_DISABLE_AUTO_UPDATE override from launch env", async () => {
  const fake = await createFakeAgy({
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "0" },
    usage: usagePayload(weeklyPayload(0.5)),
  });
  await fake.fetch();
  const invocations = await fake.readInvocations();
  expect(invocations[1]?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "0" });
});

it("stops before running quota commands when the version probe exhausts the fetch budget", async () => {
  const fake = await createFakeAgy({ timeoutMs: 150, usage: usagePayload(weeklyPayload(0.5)) });
  const releaseFile = path.join(fake.directory, "release-version");
  await fake.replace({
    version: { exitCode: 0, stdout: "1.6.4\n", waitForFile: releaseFile },
    usage: usagePayload(weeklyPayload(0.5)),
  });
  await expect(fake.fetch()).rejects.toMatchObject({ message: commandFailure });
  // Release and await the shared version probe so the child records startup, caches its version,
  // and exits before reading the invocation log or removing the temp directory. Returning a valid
  // version prevents the second inspectAgyLaunch from spawning a fresh probe if the first exits
  // while the second is still stating the binary.
  await writeFile(releaseFile, "go");
  expect((await inspectAgyLaunch(fake.launch)).version).toBe("1.6.4");
  const invocations = await fake.readInvocations();
  expect(invocations.map((entry) => entry.argv)).toEqual([["--version"]]);
});

it("parses JSON envelopes line-by-line when stdout includes CLI log noise", async () => {
  const noisy = `
    console.log("I1227 12:00:00.000000 1 startup.go:42] Initializing CLI");
    console.log(JSON.stringify(${JSON.stringify(weeklyPayload(0.4))}));
    console.log("I1227 12:00:01.000000 1 shutdown.go:10] Done");
  `;
  const fake = await createFakeAgy({ usage: noisy });
  expect(await fake.fetch()).toMatchObject({
    status: "available",
    windows: [{ id: "gemini-5h" }, { id: "gemini-weekly", usedPct: 60, remainingPct: 40 }],
  });
});

it("parses structured error JSON surrounded by log noise on non-zero exit", async () => {
  const noisyError = `
    console.log("W1227 12:00:00.000000 1 auth.go:10] Token missing");
    console.log(JSON.stringify({ status: "ERROR", error: "Authentication required" }));
    console.log("I1227 12:00:00.000001 1 exit.go:1] Exiting");
    process.exit(1);
  `;
  const fake = await createFakeAgy({ usage: noisyError });
  await expect(fake.fetch()).rejects.toThrow("Authentication required");
});

it.each([
  ["exit 0 with num_turns > 0", 0, { status: "SUCCESS", num_turns: 1, conversation_id: "" }],
  [
    "exit 0 with non-empty conversation_id",
    0,
    { status: "SUCCESS", num_turns: 0, conversation_id: "conv-123" },
  ],
  [
    "exit 1 with num_turns > 0",
    1,
    { status: "ERROR", num_turns: 1, error: "failed after starting turn" },
  ],
])(
  "refuses billed fallback -p /usage with %s and stops retrying the broken launch/version",
  async (_, exitCode, payload) => {
    const fake = await createFakeAgy({
      version: "1.5.21",
      printUsage: `${usagePayload(payload)}; process.exit(${exitCode});`,
    });
    await expect(fake.fetch()).rejects.toThrow(/model turn/i);
    await expect(fake.fetch()).rejects.toThrow(/model turn/i);
    const invocations = await fake.readInvocations();
    const printCalls = invocations.filter((entry) => entry.argv[0] === "-p");
    expect(printCalls).toHaveLength(1);
  },
);

it("preserves case-insensitive AGY_CLI_DISABLE_AUTO_UPDATE overrides and stabilizes locator order", async () => {
  const fake = await createFakeAgy({
    env: { agy_cli_disable_auto_update: "false" },
    usage: usagePayload(weeklyPayload(0.5)),
  });
  const [first] = await fake.source.discover({
    kind: "global",
    launch: {
      ...fake.launch,
      env: { Z_VAR: "2", A_VAR: "1", agy_cli_disable_auto_update: "false" },
    },
  });
  const [second] = await fake.source.discover({
    kind: "global",
    launch: {
      ...fake.launch,
      env: { A_VAR: "1", Z_VAR: "2", agy_cli_disable_auto_update: "false" },
    },
  });
  expect(second?.input).toEqual(first?.input);
  await fake.fetch();
  const invocations = await fake.readInvocations();
  const autoUpdateEntries = Object.entries(invocations[1]?.env ?? {});
  expect(autoUpdateEntries).toHaveLength(1);
  expect(autoUpdateEntries[0]?.[1]).toBe("false");
});

it("clears the billed print-mode latch when the binary is upgraded within print-mode versions", async () => {
  const fake = await createFakeAgy({
    version: "1.5.20",
    printUsage: usagePayload({ status: "SUCCESS", num_turns: 1, conversation_id: "" }),
  });
  await expect(fake.fetch()).rejects.toThrow(/model turn/i);
  await fake.replace({
    version: "1.5.21",
    printUsage: usagePayload(weeklyPayload(0.75)),
  });
  expect(await fake.fetch()).toMatchObject({
    status: "available",
    windows: [{ id: "gemini-5h" }, { id: "gemini-weekly", usedPct: 25, remainingPct: 75 }],
  });
  const invocations = await fake.readInvocations();
  const printCalls = invocations.filter((entry) => entry.argv[0] === "-p");
  expect(printCalls).toHaveLength(2);
});

it.each([
  [
    "single group",
    [
      {
        name: "Gemini Models",
        description: "Contact your administrator for usage details.",
        buckets: [],
      },
    ],
    "Contact your administrator for usage details.",
  ],
  [
    "duplicate descriptions",
    [
      {
        name: "Gemini Models",
        description: "Contact your administrator for usage details.",
        buckets: [],
      },
      {
        name: "Claude and GPT models",
        description: "Contact your administrator for usage details.",
        buckets: [],
      },
    ],
    "Contact your administrator for usage details.",
  ],
  [
    "distinct descriptions",
    [
      { name: "Gemini Models", description: "Ask Workspace admin.", buckets: [] },
      { name: "Claude Models", description: "Disabled by policy.", buckets: [] },
    ],
    "Gemini Models: Ask Workspace admin. Claude Models: Disabled by policy.",
  ],
  ["no descriptions", [], "No usage quota reported by agy"],
])("surfaces managed account empty-bucket descriptions (%s)", async (_, groups, detail) => {
  const fake = await createFakeAgy({
    usage: usagePayload({ status: "SUCCESS", command: { name: "usage", data: { groups } } }),
  });
  expect(await fake.fetch()).toEqual({
    status: "unavailable",
    problem: { kind: "no_quota", detail },
  });
});

it("uses compact group and period shorthands when multiple groups are reported", async () => {
  const fake = await createFakeAgy({
    usage: usagePayload({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.9,
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.8,
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    }),
  });
  expect(await fake.fetch()).toMatchObject({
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
  const fake = await createFakeAgy({
    usage: usagePayload({ status: "ERROR", error: "Authentication required" }),
  });
  await expect(fake.fetch()).rejects.toThrow("Authentication required");
});

const eligibilityError =
  "Eligibility check failed: your account is not eligible for Antigravity in your location";
const printError = usagePayload({ status: "ERROR", error: eligibilityError });

it.each([
  ["eligibility error", printError, eligibilityError],
  ["stderr only", "process.stderr.write('authentication token=private')", commandFailure],
  ["invalid JSON", "console.log('invalid')", commandFailure],
  [
    "success JSON",
    usagePayload({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }),
    commandFailure,
  ],
  [
    "timeout after an error",
    `${printError}; process.on('SIGTERM', () => process.exit(1)); setInterval(() => {}, 1000)`,
    commandFailure,
  ],
])("reports a failed CLI with %s", async (_, script, expected) => {
  const fake = await createFakeAgy({
    usage: `${script}; process.exitCode = 1;`,
    timeoutMs: 1500,
  });
  await expect(fake.fetch()).rejects.toMatchObject({ message: expected });
});

it("is fetched only when the user refreshes, because each fetch refreshes quota on Google's backend", () => {
  expect(new Usage().registration().refresh).toBe("manual");
});

it("maps agy's real /usage output and hides the reset time of an untouched window", async () => {
  // Captured from agy 1.5.21 `agy -p /usage --output-format json`, descriptions trimmed.
  const fake = await createFakeAgy({
    version: "1.5.21",
    printUsage: usagePayload({
      conversation_id: "",
      status: "SUCCESS",
      response: "",
      duration_seconds: 0,
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          description: "",
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.9323641657829285,
                  reset_time: "2026-12-08T06:03:55Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.7691792845726013,
                  reset_time: "2026-12-01T11:03:55Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    }),
  });
  expect(await fake.fetch()).toMatchObject({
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
  const fake = await createFakeAgy({
    usage: usagePayload({
      status: "ERROR",
      error: "/usage is not supported when authenticated with GEMINI_API_KEY",
    }),
  });
  expect(await fake.fetch()).toEqual({
    status: "unavailable",
    problem: {
      kind: "no_quota",
      detail:
        "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
    },
  });
});

it.each([
  [0, 100, 0],
  [1, 0, 100],
  [1.007751226425171, 0, 100], // gemini-weekly from agy 1.6.4 /usage
  [Number.MAX_VALUE, 0, 100],
])(
  "maps a weekly remaining fraction of %s without affecting the 5h window",
  async (fraction, usedPct, remainingPct) => {
    const fake = await createFakeAgy({ usage: usagePayload(weeklyPayload(fraction)) });
    expect(await fake.fetch()).toMatchObject({
      status: "available",
      windows: [
        { id: "gemini-5h", usedPct: expect.closeTo(4.902), remainingPct: expect.closeTo(95.098) },
        { id: "gemini-weekly", usedPct, remainingPct, resetsAt: "2026-12-27T17:45:50Z" },
      ],
    });
  },
);

it.each([-0.01, "0.5"])("rejects an invalid remaining fraction of %s", async (value) => {
  const fake = await createFakeAgy({ usage: usagePayload(weeklyPayload(value)) });
  await expect(fake.fetch()).rejects.toMatchObject({
    issues: [{ path: ["command", "data", "groups", 0, "buckets", 0, "remaining_fraction"] }],
  });
});

it("reports per-model usage when agy omits window names", async () => {
  const fake = await createFakeAgy({
    usage: usagePayload({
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
    }),
  });
  const result = await fake.fetch();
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
  const fake = await createFakeAgy({
    usage: usagePayload({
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
    }),
  });
  const result = await fake.fetch();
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
