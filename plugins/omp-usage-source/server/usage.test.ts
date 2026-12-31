import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { UsageScope } from "@getpaseo/plugin/server/usage";
import { UsageSourceRegistry } from "../../../packages/server/src/server/plugins/usage-sources/index.js";
import { discover as discoverClaude } from "../../claude-usage-source/server/usage.js";
import { discover as discoverCodex } from "../../codex-usage-source/server/usage.js";
import { inputSchema } from "../shared/input.js";
import { OmpUsageSource } from "./usage.js";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "omp-usage-source-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function writeFakeOmp(name: string, body: string): Promise<string> {
  const scriptPath = join(tempDir, name);
  await writeFile(scriptPath, `${body}\n`, "utf8");
  return scriptPath;
}

function commandLaunch(command: string, args: string[] = [], env: Record<string, string> = {}) {
  return {
    command,
    args,
    env: {
      PATH: process.env.PATH ?? "",
      ...env,
    },
  };
}

function launchOf(scriptPath: string, args: string[] = [], env: Record<string, string> = {}) {
  return commandLaunch(process.execPath, [scriptPath, ...args], env);
}

function anthropicReport(overrides: Record<string, unknown> = {}) {
  return {
    provider: "anthropic",
    fetchedAt: 1_750_000_000_000,
    limits: [
      {
        id: "anthropic:5h",
        label: "Claude 5 Hour",
        scope: { provider: "anthropic", windowId: "5h", shared: true },
        window: {
          id: "5h",
          label: "5 Hour",
          durationMs: 5 * 3600 * 1000,
          resetsAt: 1_750_018_000_000,
        },
        amount: { used: 2, limit: 100, remaining: 98, usedFraction: 0.02, unit: "percent" },
        status: "ok",
      },
      {
        id: "anthropic:7d",
        label: "Claude 7 Day",
        scope: { provider: "anthropic", windowId: "7d", shared: true },
        window: {
          id: "7d",
          label: "7 Day",
          durationMs: 7 * 86_400 * 1000,
          resetsAt: 1_750_600_000_000,
        },
        amount: { used: 3, limit: 100, remaining: 97, usedFraction: 0.03, unit: "percent" },
        status: "ok",
      },
    ],
    metadata: {
      email: "alice@example.com",
      accountId: "acct-anthropic-1",
      orgId: "org-team-1",
      orgName: "Acme",
      subscriptionPlan: "Team",
    },
    ...overrides,
  };
}

function codexReport(overrides: Record<string, unknown> = {}) {
  return {
    provider: "openai-codex",
    fetchedAt: 1_750_000_000_000,
    limits: [
      {
        id: "openai-codex:primary",
        label: "5 hours",
        scope: { provider: "openai-codex", windowId: "5h", shared: true },
        window: {
          id: "5h",
          label: "5 hours",
          durationMs: 18_000_000,
          resetsAt: 1_750_010_000_000,
        },
        amount: { usedFraction: 0.45, unit: "percent" },
        status: "ok",
      },
      {
        id: "openai-codex:secondary",
        label: "7 days",
        scope: { provider: "openai-codex", windowId: "7d", shared: true },
        window: {
          id: "7d",
          label: "7 days",
          durationMs: 604_800_000,
          resetsAt: 1_750_500_000_000,
        },
        amount: { usedFraction: 0.82, unit: "percent" },
        status: "warning",
      },
      {
        id: "openai-codex:credits",
        label: "Credits",
        scope: { provider: "openai-codex" },
        amount: { remaining: 12.5, unit: "credits" },
        status: "ok",
      },
    ],
    metadata: {
      email: "bob@example.com",
      accountId: "chatgpt-acct-1",
      planType: "plus",
    },
    ...overrides,
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidFile(pidFile: string, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      if (pid > 0) return pid;
    } catch {
      // Wait for process to write its PID file.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for PID file: ${pidFile}`);
}

describe("OmpUsageSource", () => {
  test("discovers and fetches broker-only OMP reports using configured command, prefix args, and env", async () => {
    const captureFile = join(tempDir, "capture.json");
    const fakeOmp = await writeFakeOmp(
      "fake-omp.mjs",
      `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        argv: process.argv.slice(2),
        brokerUrl: process.env.OMP_AUTH_BROKER_URL,
        brokerToken: process.env.OMP_AUTH_BROKER_TOKEN,
        profile: process.env.OMP_PROFILE,
        noColor: process.env.NO_COLOR,
      }));
      process.stdout.write(JSON.stringify({
        generatedAt: 1750000000500,
        reports: [${JSON.stringify(anthropicReport())}],
        accountsWithoutUsage: [],
        disabledCredentials: [],
        capacity: {},
      }));
      `,
    );

    const source = new OmpUsageSource();
    const accounts = await source.discover({
      kind: "global",
      launch: launchOf(fakeOmp, ["--profile", "broker"], {
        OMP_AUTH_BROKER_URL: "http://127.0.0.1:9999",
        OMP_AUTH_BROKER_TOKEN: "secret-broker-token",
        OMP_PROFILE: "broker",
      }),
    });

    expect(accounts).toHaveLength(1);
    const account = accounts[0]!;
    expect(account.key).toMatch(/^anthropic\.[a-f0-9]{32}$/);
    expect(account.key).not.toContain("alice");
    expect(account.label).toBe("Anthropic · alice@example.com");
    expect(account.harness).toBe("OMP");
    expect(account.provider).toBe("omp");
    // Input must remain opaque and never carry raw env secrets across IPC.
    expect(JSON.stringify(account.input)).not.toContain("secret-broker-token");
    expect(inputSchema.parse(account.input)).toEqual({
      launch: expect.any(String),
      accountKey: account.key,
    });

    const capture = JSON.parse(await readFile(captureFile, "utf8")) as Record<string, unknown>;
    expect(capture).toEqual({
      argv: ["--profile", "broker", "usage", "--json"],
      brokerUrl: "http://127.0.0.1:9999",
      brokerToken: "secret-broker-token",
      profile: "broker",
      noColor: "1",
    });

    const report = await source.fetch(account.input);
    expect(report).toEqual({
      status: "available",
      planLabel: "Team",
      observedAt: new Date(1_750_000_000_000).toISOString(),
      windows: [
        {
          id: "anthropic:5h",
          label: "Claude 5 Hour",
          shortLabel: "5h",
          summary: true,
          usedPct: 2,
          remainingPct: 98,
          durationSeconds: 18_000,
          resetsAt: new Date(1_750_018_000_000).toISOString(),
          tone: "ok",
        },
        {
          id: "anthropic:7d",
          label: "Claude 7 Day",
          shortLabel: "wk",
          summary: true,
          usedPct: 3,
          remainingPct: 97,
          durationSeconds: 604_800,
          resetsAt: new Date(1_750_600_000_000).toISOString(),
          tone: "ok",
        },
      ],
      balances: [],
      details: [],
    });
  });

  test("maps local multi-provider and multi-account reports including balances, scoped tiers, and same-email org disambiguation", async () => {
    const countFile = join(tempDir, "count.txt");
    const payload = {
      generatedAt: 1_750_000_001_000,
      reports: [
        anthropicReport({
          limits: [
            ...anthropicReport().limits,
            {
              id: "anthropic:7d:opus",
              label: "Claude 7 Day (Opus)",
              scope: { provider: "anthropic", windowId: "7d", tier: "opus" },
              window: {
                id: "7d",
                label: "7 Day",
                durationMs: 7 * 86_400 * 1000,
                resetsAt: 1_750_600_000_000,
              },
              amount: { usedFraction: 0.75, unit: "percent" },
              status: "warning",
            },
            {
              id: "anthropic:extra",
              label: "Claude Extra Usage",
              scope: { provider: "anthropic", windowId: "extra" },
              amount: { used: 12.5, limit: 50, remaining: 37.5, usedFraction: 0.25, unit: "usd" },
              status: "ok",
            },
          ],
          metadata: {
            email: "alice@example.com",
            accountId: "acct-1",
            orgId: "org-a",
            orgName: "Org Alpha",
            subscriptionPlan: "Max 20x",
            credentialId: 1,
          },
        }),
        anthropicReport({
          metadata: {
            email: "alice@example.com",
            accountId: "acct-1",
            orgId: "org-b",
            orgName: "Org Beta",
            subscriptionPlan: "Team",
            credentialId: 2,
          },
        }),
        codexReport(),
      ],
      accountsWithoutUsage: [
        {
          provider: "anthropic",
          type: "oauth",
          email: "expired@example.com",
          accountId: "acct-expired",
          expires: 1_749_999_000_000,
        },
        {
          provider: "openai-codex",
          type: "oauth",
          email: "rejected@example.com",
          accountId: "acct-rejected",
          usageAuthRejected: 401,
        },
        {
          provider: "anthropic",
          type: "api_key",
        },
      ],
      disabledCredentials: [],
      capacity: {},
    };

    const fakeOmp = await writeFakeOmp(
      "fake-omp-multi.mjs",
      `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      const file = ${JSON.stringify(countFile)};
      const count = existsSync(file) ? Number(readFileSync(file, "utf8")) + 1 : 1;
      writeFileSync(file, String(count));
      process.stdout.write(${JSON.stringify(JSON.stringify(payload))});
      `,
    );

    const source = new OmpUsageSource();
    const accounts = await source.discover({
      kind: "global",
      launch: launchOf(fakeOmp),
    });

    // 3 live reports + 2 actionable unreported OAuth accounts (API key skipped).
    expect(accounts).toHaveLength(5);
    const keys = accounts.map((account) => account.key);
    expect(new Set(keys).size).toBe(5);
    expect(accounts.map((account) => account.label)).toEqual([
      "Anthropic · alice@example.com (Org Alpha)",
      "Anthropic · alice@example.com (Org Beta)",
      "OpenAI Codex · bob@example.com",
      "Anthropic · expired@example.com",
      "OpenAI Codex · rejected@example.com",
    ]);

    // Concurrent fetch for all 5 discovered accounts coalesces into one subprocess.
    const reports = await Promise.all(accounts.map((account) => source.fetch(account.input)));
    expect(Number(await readFile(countFile, "utf8"))).toBe(2);

    expect(reports[0]).toMatchObject({
      status: "available",
      planLabel: "Max 20x",
      windows: [
        { id: "anthropic:5h", summary: true, usedPct: 2 },
        { id: "anthropic:7d", summary: true, usedPct: 3 },
        { id: "anthropic:7d:opus", shortLabel: "wk opus", usedPct: 75, tone: "warning" },
      ],
      balances: [
        {
          id: "anthropic:extra",
          label: "Claude Extra Usage",
          used: 12.5,
          remaining: 37.5,
          limit: 50,
          unit: "usd",
          tone: "ok",
        },
      ],
    });

    expect(reports[2]).toMatchObject({
      status: "available",
      planLabel: "plus",
      windows: [
        { id: "openai-codex:primary", usedPct: 45, tone: "ok", summary: true },
        { id: "openai-codex:secondary", usedPct: 82, tone: "warning", summary: true },
      ],
      balances: [{ id: "openai-codex:credits", remaining: 12.5, unit: "credits", tone: "ok" }],
    });

    expect(reports[3]).toEqual({
      status: "unavailable",
      problem: {
        kind: "expired",
        expiresAt: new Date(1_749_999_000_000).toISOString(),
        refreshedBy: "omp",
      },
    });

    expect(reports[4]).toEqual({
      status: "unavailable",
      problem: {
        kind: "rejected",
        status: 401,
        refreshedBy: "omp",
      },
    });

    // A subsequent manual refresh fetch runs omp fresh (1 new subprocess, coalesced across accounts).
    await Promise.all([source.fetch(accounts[0]!.input), source.fetch(accounts[2]!.input)]);
    expect(Number(await readFile(countFile, "utf8"))).toBe(3);
  });

  test("per-account fetch refreshes live data even immediately after an unconsumed rediscovery", async () => {
    const pctFile = join(tempDir, "pct.txt");
    await writeFile(pctFile, "10");
    const fakeOmp = await writeFakeOmp(
      "fake-omp-refresh.mjs",
      `
      import { readFileSync } from "node:fs";
      const pct = Number(readFileSync(${JSON.stringify(pctFile)}, "utf8").trim());
      process.stdout.write(JSON.stringify({
        generatedAt: 1750000000000,
        reports: [{
          provider: "anthropic",
          fetchedAt: 1750000000000,
          limits: [{
            id: "anthropic:5h",
            label: "Claude 5 Hour",
            scope: { provider: "anthropic", windowId: "5h", shared: true },
            window: { id: "5h", label: "5 Hour", durationMs: 18000000, resetsAt: 1750018000000 },
            amount: { used: pct, limit: 100, remaining: 100 - pct, usedFraction: pct / 100, unit: "percent" },
            status: "ok",
          }],
          metadata: { email: "alice@example.com", accountId: "acct-1", orgId: "org-1" },
        }],
      }));
      `,
    );

    const source = new OmpUsageSource();
    const launch = launchOf(fakeOmp);
    const [account] = await source.discover({ kind: "global", launch });
    const first = await source.fetch(account!.input);
    expect(first.status === "available" ? first.windows[0]?.usedPct : null).toBe(10);

    // A second host list runs discovery while the daemon cache serves the cached report (no fetch).
    await source.discover({ kind: "global", launch });
    await writeFile(pctFile, "90");

    // Per-account refresh skips discovery and must observe 90%, not the earlier 10% discovery snapshot.
    const refreshed = await source.fetch(account!.input);
    expect(refreshed.status === "available" ? refreshed.windows[0]?.usedPct : null).toBe(90);
  });

  test("scopes session discovery to OMP and filters by model provider while coalescing concurrent scopes", async () => {
    const countFile = join(tempDir, "session-count.txt");
    const fakeOmp = await writeFakeOmp(
      "fake-omp-session.mjs",
      `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      const file = ${JSON.stringify(countFile)};
      const count = existsSync(file) ? Number(readFileSync(file, "utf8")) + 1 : 1;
      writeFileSync(file, String(count));
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          generatedAt: 1750000000000,
          reports: [${JSON.stringify(anthropicReport())}, ${JSON.stringify(codexReport())}],
          accountsWithoutUsage: [],
        }));
      }, 40);
      `,
    );

    const source = new OmpUsageSource();
    const sharedLaunch = launchOf(fakeOmp);

    // Non-OMP session scopes return empty without spawning omp.
    expect(
      await source.discover({
        kind: "session",
        provider: "claude",
        model: "anthropic/claude-opus-4-6",
        env: {},
        launch: sharedLaunch,
      }),
    ).toEqual([]);

    // Concurrent OMP session scopes for different models on the same launch share one subprocess.
    const [anthropicAccounts, codexAccounts, openrouterAccounts, allAccounts] = await Promise.all([
      source.discover({
        kind: "session",
        provider: "omp",
        model: "anthropic/claude-opus-4-6",
        env: {},
        launch: sharedLaunch,
      }),
      source.discover({
        kind: "session",
        provider: "omp",
        model: "openai-codex/gpt-5.4",
        env: {},
        launch: sharedLaunch,
      }),
      source.discover({
        kind: "session",
        provider: "omp",
        model: "openrouter/anthropic/claude-sonnet-4",
        env: {},
        launch: sharedLaunch,
      }),
      source.discover({
        kind: "session",
        provider: "omp",
        env: {},
        launch: sharedLaunch,
      }),
    ]);

    expect(Number(await readFile(countFile, "utf8"))).toBe(1);
    expect(anthropicAccounts.map((account) => account.label)).toEqual([
      "Anthropic · alice@example.com",
    ]);
    expect(codexAccounts.map((account) => account.label)).toEqual([
      "OpenAI Codex · bob@example.com",
    ]);
    expect(openrouterAccounts).toEqual([]);
    expect(allAccounts).toHaveLength(2);
  });

  test("handles missing binary, unsupported older omp versions, and malformed JSON non-fatally", async () => {
    const source = new OmpUsageSource();

    // Missing binary (ENOENT)
    expect(
      await source.discover({
        kind: "global",
        launch: commandLaunch(join(tempDir, "nonexistent-omp")),
      }),
    ).toEqual([]);

    // Missing binary via Windows cmd.exe shim error treats it as unavailable cleanly.
    const cmdMissingOmp = await writeFakeOmp(
      "win-missing-omp.mjs",
      `
      process.stderr.write("'omp' is not recognized as an internal or external command,\\r\\noperable program or batch file.\\r\\n");
      process.exit(1);
      `,
    );
    expect(await source.discover({ kind: "global", launch: launchOf(cmdMissingOmp) })).toEqual([]);

    // Older omp without `usage` / `--json` (unknown flag)
    const oldFlagOmp = await writeFakeOmp(
      "old-flag-omp.mjs",
      `
      process.stderr.write("Error: Nonexistent flag: --json\\nSee more help with --help\\n");
      process.exit(2);
      `,
    );
    expect(await source.discover({ kind: "global", launch: launchOf(oldFlagOmp) })).toEqual([]);

    // Older omp printing help text with exit 0
    const helpOmp = await writeFakeOmp(
      "help-omp.mjs",
      `
      process.stdout.write("USAGE\\n  $ omp [PROMPT]\\n");
      `,
    );
    expect(await source.discover({ kind: "global", launch: launchOf(helpOmp) })).toEqual([]);

    // Malformed JSON output
    const modeFile = join(tempDir, "mode.txt");
    await writeFile(modeFile, "malformed");
    const flakeyOmp = await writeFakeOmp(
      "malformed-omp.mjs",
      `
      import { readFileSync } from "node:fs";
      const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
      if (mode === "ok") {
        process.stdout.write(JSON.stringify({
          generatedAt: 1750000000000,
          reports: [${JSON.stringify(anthropicReport())}],
        }));
      } else {
        process.stdout.write("{not valid json");
      }
      `,
    );

    // Malformed JSON during discover skips gracefully.
    expect(await source.discover({ kind: "global", launch: launchOf(flakeyOmp) })).toEqual([]);

    // Discover valid once, consume it, then break output -> fetch reports a clean error.
    await writeFile(modeFile, "ok");
    const [account] = await source.discover({ kind: "global", launch: launchOf(flakeyOmp) });
    expect((await source.fetch(account!.input)).status).toBe("available");

    await writeFile(modeFile, "malformed");
    const failed = await source.fetch(account!.input);
    expect(failed.status).toBe("error");
  });

  test("bounds hung omp subprocesses with timeout and kills processes that ignore SIGTERM", async () => {
    const pidFile = join(tempDir, "hung.pid");
    const hungOmp = await writeFakeOmp(
      "hung-omp.mjs",
      `
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {});
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
      `,
    );

    const source = new OmpUsageSource({ timeoutMs: 400, killGraceMs: 80 });
    await expect(source.discover({ kind: "global", launch: launchOf(hungOmp) })).rejects.toThrow(
      /timed out/i,
    );

    const pid = Number((await readFile(pidFile, "utf8")).trim());
    // Wait briefly for OS to reap the SIGKILLed child.
    const deadline = Date.now() + 2_000;
    while (isProcessAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(isProcessAlive(pid)).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "terminates wrapped command process trees when launcher exits on SIGTERM while grandchild holds stdout",
    async () => {
      const childPidFile = join(tempDir, "grandchild.pid");
      const grandchildScript = join(tempDir, "grandchild.mjs");
      await writeFile(
        grandchildScript,
        `
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {});
      writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
      `,
        "utf8",
      );
      const wrapperOmp = await writeFakeOmp(
        "wrapper-omp.mjs",
        `
      import { spawn } from "node:child_process";
      spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: ["ignore", "inherit", "inherit"] });
      process.on("SIGTERM", () => process.exit(0));
      setInterval(() => {}, 1000);
      `,
      );

      const controller = new AbortController();
      const source = new OmpUsageSource({ timeoutMs: 10_000, killGraceMs: 60 });
      const promise = source.discover(
        { kind: "global", launch: launchOf(wrapperOmp) },
        { signal: controller.signal },
      );

      const childPid = await waitForPidFile(childPidFile, 5_000);
      const abortedAt = Date.now();
      controller.abort(new Error("trigger wrapped teardown"));
      await expect(promise).rejects.toThrow(/abort|cancel/i);
      expect(Date.now() - abortedAt).toBeLessThan(2_000);

      const deadline = Date.now() + 2_000;
      while (isProcessAlive(childPid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(isProcessAlive(childPid)).toBe(false);
    },
  );

  test("honors AbortSignal cancellation and terminates the child process", async () => {
    const pidFile = join(tempDir, "aborted.pid");
    const slowOmp = await writeFakeOmp(
      "slow-omp.mjs",
      `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
      `,
    );

    const controller = new AbortController();
    const source = new OmpUsageSource({ timeoutMs: 10_000, killGraceMs: 60 });
    const promise = source.discover(
      { kind: "global", launch: launchOf(slowOmp) },
      { signal: controller.signal },
    );

    const pid = await waitForPidFile(pidFile, 5_000);
    expect(pid).toBeGreaterThan(0);

    controller.abort(new Error("cancelled by caller"));
    await expect(promise).rejects.toThrow(/abort|cancel/i);

    const reapDeadline = Date.now() + 2_000;
    while (isProcessAlive(pid) && Date.now() < reapDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(isProcessAlive(pid)).toBe(false);
  });

  test("prevents duplicate OMP accounts across omp, claude, and codex usage sources while preserving native accounts", async () => {
    const home = join(tempDir, "home");
    const ompDbPath = join(home, ".omp", "agent", "agent.db");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(home, ".omp", "agent"), { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });
    await mkdir(join(home, ".codex"), { recursive: true });

    // Local OMP database holds both Anthropic and Codex OAuth credentials.
    const db = new DatabaseSync(ompDbPath);
    db.exec(
      "CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, credential_type TEXT, data TEXT, disabled_cause TEXT)",
    );
    const insert = db.prepare("INSERT INTO auth_credentials VALUES (?, ?, ?, ?, ?)");
    insert.run(
      1,
      "anthropic",
      "oauth",
      JSON.stringify({
        access: "omp-claude-token",
        accountId: "omp-claude",
        expires: 9_999_999_999_000,
      }),
      null,
    );
    insert.run(
      2,
      "openai-codex",
      "oauth",
      JSON.stringify({
        access: "omp-codex-token",
        accountId: "omp-codex",
        expires: 9_999_999_999_000,
      }),
      null,
    );
    db.close();

    // Native Claude Code and Codex CLI logins also exist on disk.
    await writeFile(
      join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "native-claude-token" } }),
    );
    await writeFile(
      join(home, ".codex", "auth.json"),
      JSON.stringify({
        tokens: { access_token: "native-codex-token", account_id: "native-codex" },
      }),
    );

    const fakeOmp = await writeFakeOmp(
      "fake-omp-registry.mjs",
      `
      process.stdout.write(JSON.stringify({
        generatedAt: 1750000000000,
        reports: [${JSON.stringify(anthropicReport())}, ${JSON.stringify(codexReport())}],
      }));
      `,
    );

    const ompSource = new OmpUsageSource();
    const lookup = { home, env: { HOME: home }, platform: "linux" as const };
    const profileFetch: typeof fetch = async (_url, init) => {
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      if (auth.includes("omp-claude-token")) {
        return Response.json({
          account: { uuid: "omp-claude-acct", email: "omp-dup@example.com" },
          organization: { uuid: "omp-org" },
        });
      }
      return Response.json({
        account: { uuid: "native-claude-acct", email: "native@example.com" },
        organization: { uuid: "native-org" },
      });
    };

    const registry = new UsageSourceRegistry(Date.now, 300_000, { warn: () => {} });
    registry.register({
      id: "claude",
      label: "Claude",
      providers: ["claude", "pi"],
      discover: (scope: UsageScope) => discoverClaude(scope, lookup, profileFetch),
      fetch: async () => ({ status: "available", windows: [] }),
    });
    registry.register({
      id: "codex",
      label: "Codex",
      providers: ["codex", "opencode", "pi"],
      discover: (scope: UsageScope) => discoverCodex(scope, lookup),
      fetch: async () => ({ status: "available", windows: [] }),
    });
    registry.register({
      id: "omp",
      label: "Oh My Pi",
      provider: "omp",
      providers: ["omp"],
      discover: (scope: UsageScope) =>
        ompSource.discover(
          scope.kind === "global" ? { kind: "global", launch: launchOf(fakeOmp) } : scope,
        ),
      fetch: (input) => ompSource.fetch(input),
    });

    const reports = await registry.listReports();
    expect(reports.map((entry) => [entry.sourceId, entry.account.label])).toEqual([
      ["claude", "native@example.com"],
      ["codex", undefined],
      ["omp", "Anthropic · alice@example.com"],
      ["omp", "OpenAI Codex · bob@example.com"],
    ]);

    // Profile target resolution links OMP profiles to matching OMP reports only.
    const resolved = await registry.resolveTargetReports(
      [
        {
          kind: "session",
          provider: "omp",
          model: "anthropic/claude-opus-4-6",
          env: { HOME: home },
          launch: launchOf(fakeOmp),
        },
        {
          kind: "session",
          provider: "omp",
          model: "openai-codex/gpt-5.4",
          env: { HOME: home },
          launch: launchOf(fakeOmp),
        },
      ],
      { maxWaitMs: 5_000 },
    );

    expect(resolved[0]?.map((entry) => entry.id)).toEqual([reports[2]!.id]);
    expect(resolved[1]?.map((entry) => entry.id)).toEqual([reports[3]!.id]);
  });

  test("host discovery resolves OMP broker env and custom command configured only on the OMP provider without leaking secrets", async () => {
    const fakeOmp = await writeFakeOmp(
      "fake-omp-host-provider.mjs",
      `
      if (process.env.OMP_AUTH_BROKER_URL === "http://127.0.0.1:4321" && process.env.OMP_AUTH_BROKER_TOKEN === "provider-only-secret") {
        process.stdout.write(JSON.stringify({
          generatedAt: 1750000000000,
          reports: [${JSON.stringify(anthropicReport())}],
          accountsWithoutUsage: [],
        }));
      } else {
        process.stdout.write(JSON.stringify({
          generatedAt: 1750000000000,
          reports: [],
          accountsWithoutUsage: [],
        }));
      }
      `,
    );

    const ompSource = new OmpUsageSource({ baseEnv: { PATH: process.env.PATH ?? "" } });
    const spyScopes: UsageScope[] = [];
    const registry = new UsageSourceRegistry(
      Date.now,
      300_000,
      { warn: () => {} },
      {
        hasAgent: () => false,
        usageSession: () => null,
        usageProviders: async () => ({
          environments: [
            {
              id: "omp-1",
              provider: "omp",
              label: "OMP (Broker)",
              env: {
                PATH: process.env.PATH ?? "",
                OMP_AUTH_BROKER_URL: "http://127.0.0.1:4321",
                OMP_AUTH_BROKER_TOKEN: "provider-only-secret",
                OMP_PROFILE: "broker",
              },
              configuredEnvKeys: ["OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN", "OMP_PROFILE"],
              launch: { command: process.execPath, args: [fakeOmp] },
            },
          ],
          hostProviders: [],
        }),
      },
    );
    registry.register({
      id: "omp",
      label: "Oh My Pi",
      provider: "omp",
      providers: ["omp"],
      discover: (scope) =>
        ompSource.discover(
          scope.kind === "global"
            ? { kind: "global", launch: commandLaunch(join(tempDir, "missing-global-omp")) }
            : scope,
        ),
      fetch: (input) => ompSource.fetch(input),
    });
    registry.register({
      id: "spy",
      label: "Spy",
      providers: ["omp"],
      discover: async (scope) => {
        spyScopes.push(scope);
        return [];
      },
      fetch: async () => ({ status: "available", windows: [] }),
    });

    const reports = await registry.listReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      sourceId: "omp",
      account: { label: "Anthropic · alice@example.com" },
      report: { status: "available", planLabel: "Team" },
    });

    // Non-owner source receives only sanitized locator env, never broker secrets or launch.
    expect(JSON.stringify(spyScopes)).not.toContain("provider-only-secret");
    expect(JSON.stringify(spyScopes)).not.toContain("OMP_AUTH_BROKER_URL");
    for (const scope of spyScopes) {
      expect(scope.launch).toBeUndefined();
    }
  });

  test("cold profile and host lookups run omp once via discovery report while standalone per-account refreshes run live", async () => {
    const countFile = join(tempDir, "single-run-count.txt");
    const pctFile = join(tempDir, "single-run-pct.txt");
    await writeFile(pctFile, "15");
    const slowOmp = await writeFakeOmp(
      "fake-omp-slow.mjs",
      `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      const countFile = ${JSON.stringify(countFile)};
      const count = existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) + 1 : 1;
      writeFileSync(countFile, String(count));
      const pct = Number(readFileSync(${JSON.stringify(pctFile)}, "utf8").trim());
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          generatedAt: 1750000000000,
          reports: [{
            provider: "anthropic",
            fetchedAt: 1750000000000,
            limits: [{
              id: "anthropic:5h",
              label: "Claude 5 Hour",
              scope: { provider: "anthropic", windowId: "5h", shared: true },
              window: { id: "5h", label: "5 Hour", durationMs: 18000000, resetsAt: 1750018000000 },
              amount: { used: pct, limit: 100, remaining: 100 - pct, usedFraction: pct / 100, unit: "percent" },
              status: "ok",
            }],
            metadata: { email: "alice@example.com", accountId: "acct-slow", orgId: "org-slow" },
          }],
        }));
      }, 850);
      `,
    );

    const ompSource = new OmpUsageSource();
    const launch = launchOf(slowOmp);
    const registry = new UsageSourceRegistry(Date.now, 300_000, { warn: () => {} });
    registry.register({
      id: "omp",
      label: "Oh My Pi",
      provider: "omp",
      providers: ["omp"],
      discover: (scope) =>
        ompSource.discover(scope.kind === "global" ? { kind: "global", launch } : scope),
      fetch: (input) => ompSource.fetch(input),
    });

    // Cold profile lookup (1.5s budget with ~850ms omp command) must succeed in 1 invocation, not time out as pending.
    const [resolved] = await registry.resolveTargetReports(
      [
        {
          kind: "session",
          provider: "omp",
          model: "anthropic/claude-opus-4-6",
          env: {},
          launch,
        },
      ],
      { maxWaitMs: 1_500 },
    );
    expect(resolved).toHaveLength(1);
    expect(resolved![0]).toMatchObject({
      status: "ready",
      stale: false,
      entry: {
        report: {
          status: "available",
          windows: [expect.objectContaining({ id: "anthropic:5h", usedPct: 15 })],
        },
      },
    });
    expect(Number(await readFile(countFile, "utf8"))).toBe(1);

    // Warm host list runs discovery (count -> 2), then per-account forceRefresh skips discovery and runs live (count -> 3).
    const listed = await registry.listReports();
    expect(listed).toHaveLength(1);
    expect(Number(await readFile(countFile, "utf8"))).toBe(2);

    await writeFile(pctFile, "88");
    const [refreshed] = await registry.listReports({
      reportIds: [listed[0]!.id],
      forceRefresh: true,
    });
    expect(refreshed?.report).toMatchObject({
      status: "available",
      windows: [expect.objectContaining({ id: "anthropic:5h", usedPct: 88 })],
    });
    expect(Number(await readFile(countFile, "utf8"))).toBe(3);
  });

  test("deduplicates credential-ID-only OMP reports across launches with unrelated env differences while separating profiles", async () => {
    const fakeOmp = await writeFakeOmp(
      "fake-omp-synthetic.mjs",
      `
      process.stdout.write(JSON.stringify({
        generatedAt: 1750000000000,
        reports: [{
          provider: "synthetic",
          fetchedAt: 1750000000000,
          limits: [{
            id: "synthetic:5h",
            label: "5 Hour",
            scope: { provider: "synthetic", windowId: "5h", shared: true },
            window: { id: "5h", label: "5 Hour", durationMs: 18000000, resetsAt: 1750018000000 },
            amount: { usedFraction: 0.2, unit: "percent" },
            status: "ok",
          }],
          metadata: { credentialId: 7 },
        }],
        accountsWithoutUsage: [],
      }));
      `,
    );

    const home = join(tempDir, "home");
    const ompSource = new OmpUsageSource({ baseEnv: { PATH: process.env.PATH ?? "", HOME: home } });
    const registry = new UsageSourceRegistry(
      Date.now,
      300_000,
      { warn: () => {} },
      {
        hasAgent: () => false,
        usageSession: () => null,
        usageProviders: async () => ({
          environments: [
            {
              id: "omp-1",
              provider: "omp",
              label: "OMP (TZ override)",
              env: { PATH: process.env.PATH ?? "", HOME: home, TZ: "America/New_York" },
              configuredEnvKeys: ["TZ"],
              launch: { command: process.execPath, args: [fakeOmp] },
            },
            {
              id: "omp-2",
              provider: "omp",
              label: "OMP (Work profile)",
              env: { PATH: process.env.PATH ?? "", HOME: home, OMP_PROFILE: "work" },
              configuredEnvKeys: ["OMP_PROFILE"],
              launch: { command: process.execPath, args: [fakeOmp] },
            },
          ],
          hostProviders: [],
        }),
      },
    );
    registry.register({
      id: "omp",
      label: "Oh My Pi",
      provider: "omp",
      providers: ["omp"],
      discover: (scope) =>
        ompSource.discover(
          scope.kind === "global"
            ? { kind: "global", launch: launchOf(fakeOmp, [], { HOME: home, TZ: "UTC" }) }
            : scope,
        ),
      fetch: (input) => ompSource.fetch(input),
    });

    const reports = await registry.listReports();
    // Global (TZ=UTC) and custom provider (TZ=America/New_York) deduplicate into 1 report;
    // the distinct OMP_PROFILE="work" store stays separate -> 2 reports total.
    expect(reports).toHaveLength(2);
    expect(new Set(reports.map((entry) => entry.id)).size).toBe(2);
  });

  test("preserves separate credential-ID-only reports across distinct custom OMP wrapper commands", async () => {
    const wrapperA = await writeFakeOmp(
      "fake-omp-wrapper-a.mjs",
      `
      process.stdout.write(JSON.stringify({
        generatedAt: 1750000000000,
        reports: [{
          provider: "synthetic",
          fetchedAt: 1750000000000,
          limits: [{
            id: "synthetic:5h",
            label: "5 Hour",
            scope: { provider: "synthetic", windowId: "5h", shared: true },
            window: { id: "5h", label: "5 Hour", durationMs: 18000000, resetsAt: 1750018000000 },
            amount: { usedFraction: 0.15, unit: "percent" },
            status: "ok",
          }],
          metadata: { credentialId: 7 },
        }],
        accountsWithoutUsage: [],
      }));
      `,
    );
    const wrapperB = await writeFakeOmp(
      "fake-omp-wrapper-b.mjs",
      `
      process.stdout.write(JSON.stringify({
        generatedAt: 1750000000000,
        reports: [{
          provider: "synthetic",
          fetchedAt: 1750000000000,
          limits: [{
            id: "synthetic:5h",
            label: "5 Hour",
            scope: { provider: "synthetic", windowId: "5h", shared: true },
            window: { id: "5h", label: "5 Hour", durationMs: 18000000, resetsAt: 1750018000000 },
            amount: { usedFraction: 0.85, unit: "percent" },
            status: "warning",
          }],
          metadata: { credentialId: 7 },
        }],
        accountsWithoutUsage: [],
      }));
      `,
    );

    const home = join(tempDir, "home");
    const ompSource = new OmpUsageSource({ baseEnv: { PATH: process.env.PATH ?? "", HOME: home } });
    const registry = new UsageSourceRegistry(
      Date.now,
      300_000,
      { warn: () => {} },
      {
        hasAgent: () => false,
        usageSession: () => null,
        usageProviders: async () => ({
          environments: [
            {
              id: "omp-1",
              provider: "omp",
              label: "OMP (Store A)",
              env: { PATH: process.env.PATH ?? "", HOME: home },
              configuredEnvKeys: [],
              launch: { command: process.execPath, args: [wrapperA] },
            },
            {
              id: "omp-2",
              provider: "omp",
              label: "OMP (Store B)",
              env: { PATH: process.env.PATH ?? "", HOME: home },
              configuredEnvKeys: [],
              launch: { command: process.execPath, args: [wrapperB] },
            },
          ],
          hostProviders: [],
        }),
      },
    );
    registry.register({
      id: "omp",
      label: "Oh My Pi",
      provider: "omp",
      providers: ["omp"],
      discover: (scope) =>
        ompSource.discover(
          scope.kind === "global"
            ? { kind: "global", launch: commandLaunch(join(tempDir, "missing-global-omp")) }
            : scope,
        ),
      fetch: (input) => ompSource.fetch(input),
    });

    const reports = await registry.listReports();
    expect(reports).toHaveLength(2);
    expect(
      reports
        .map((entry) =>
          entry.report.status === "available" ? entry.report.windows[0]?.usedPct : null,
        )
        .sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([15, 85]);
  });

  test("bounds remembered launches with LRU eviction past maxLaunches", async () => {
    const fakeOmp = await writeFakeOmp(
      "fake-omp-lru.mjs",
      `
      process.stdout.write(JSON.stringify({
        generatedAt: 1750000000000,
        reports: [${JSON.stringify(anthropicReport())}],
        accountsWithoutUsage: [],
      }));
      `,
    );

    const source = new OmpUsageSource({ maxLaunches: 2 });
    const [acct1] = await source.discover({
      kind: "global",
      launch: { command: process.execPath, args: [fakeOmp], env: { SLOT: "1" } },
    });
    const [acct2] = await source.discover({
      kind: "global",
      launch: { command: process.execPath, args: [fakeOmp], env: { SLOT: "2" } },
    });
    // Touch acct1 so acct2 becomes least-recently-used.
    await expect(source.fetch(acct1!.input)).resolves.toMatchObject({ status: "available" });

    // Adding a 3rd launch evicts acct2 while keeping acct1 and acct3.
    const [acct3] = await source.discover({
      kind: "global",
      launch: { command: process.execPath, args: [fakeOmp], env: { SLOT: "3" } },
    });
    await expect(source.fetch(acct1!.input)).resolves.toMatchObject({ status: "available" });
    await expect(source.fetch(acct3!.input)).resolves.toMatchObject({ status: "available" });
    await expect(source.fetch(acct2!.input)).rejects.toThrow("Oh My Pi launch no longer exists");
  });
});
