import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { GrokUsageSource, createGrokUsageSource, mapGrokCliUsageReport } from "./usage-source.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10 })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFakeGrok(options: {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}): Promise<{ command: string; args: string[]; logPath: string }> {
  const dir = await makeTempDir("grok-usage-bin-");
  const logPath = path.join(dir, "invocation.json");
  const scriptPath = path.join(dir, "grok.cjs");
  const script = `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  grokHome: process.env.GROK_HOME ?? null,
  disableAutoUpdater: process.env.GROK_DISABLE_AUTOUPDATER ?? null,
}));
${options.stdout !== undefined ? `process.stdout.write(${JSON.stringify(options.stdout)});` : ""}
${options.stderr !== undefined ? `process.stderr.write(${JSON.stringify(options.stderr)});` : ""}
process.exitCode = ${options.exitCode ?? 0};
`;
  await writeFile(scriptPath, script, "utf8");
  return {
    command: process.execPath,
    args: [scriptPath, "--no-auto-update", "agent", "--no-leader", "stdio"],
    logPath,
  };
}

function makeLaunch(
  command: string,
  env: Record<string, string>,
  args: string[] = ["--no-auto-update", "agent", "--no-leader", "stdio"],
): ProviderLaunch {
  return {
    command,
    args,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...env,
    },
  };
}

describe("grok-provider usage source", () => {
  it("registers with stable id, Grok Build branding, icon, provider scope, and automatic refresh", () => {
    const registration = createGrokUsageSource();
    expect(registration.id).toBe("grok");
    expect(registration.label).toBe("Grok Build");
    expect(registration.icon).toBe("icon.svg");
    expect(registration.provider).toBe("grok");
    expect(registration.providers).toEqual(["grok", "opencode"]);
    expect(registration.locatorEnvKeys).toEqual(["GROK_HOME"]);
    expect(registration.refresh).toBeUndefined();
  });

  it("maps live Free plan output (period: null, usedPercent: 0.0, payAsYouGo disabled)", () => {
    const report = mapGrokCliUsageReport({
      status: "ok",
      plan: "Free",
      period: null,
      usedPercent: 0.0,
      resetsAt: "2027-01-25T11:25:55Z",
      payAsYouGo: { mode: "disabled" },
      partialFailure: null,
    });

    expect(report).toEqual({
      status: "available",
      planLabel: "Free",
      windows: [
        {
          id: "included",
          label: "Included",
          shortLabel: "",
          summary: true,
          usedPct: 0,
          remainingPct: 100,
          resetsAt: "2027-01-25T11:25:55Z",
          tone: "ok",
        },
      ],
      balances: [],
      details: [{ id: "pay_as_you_go", label: "Pay as you go", value: "Disabled" }],
    });
  });

  it("maps weekly and monthly periods with warning/danger tones and tolerates unknown extra fields", () => {
    const weekly = mapGrokCliUsageReport({
      status: "ok",
      plan: "Pro",
      period: "weekly",
      usedPercent: 72.5,
      resetsAt: "2027-01-08T00:00:00Z",
      payAsYouGo: null,
      partialFailure: null,
      futureField: { ignored: true },
    });

    expect(weekly).toEqual({
      status: "available",
      planLabel: "Pro",
      windows: [
        {
          id: "weekly",
          label: "Weekly",
          shortLabel: "wk",
          summary: true,
          usedPct: 72.5,
          remainingPct: 27.5,
          durationSeconds: 7 * 86400,
          resetsAt: "2027-01-08T00:00:00Z",
          tone: "warning",
        },
      ],
      balances: [],
      details: [],
    });

    const monthly = mapGrokCliUsageReport({
      status: "ok",
      plan: "Max",
      period: "monthly",
      usedPercent: 94,
      resetsAt: "not-a-timestamp",
      payAsYouGo: null,
      partialFailure: null,
    });

    expect(monthly).toEqual({
      status: "available",
      planLabel: "Max",
      windows: [
        {
          id: "monthly",
          label: "Monthly",
          shortLabel: "mo",
          summary: true,
          usedPct: 94,
          remainingPct: 6,
          resetsAt: null,
          tone: "danger",
        },
      ],
      balances: [],
      details: [],
    });
  });

  it("maps all payAsYouGo modes cleanly", () => {
    const limited = mapGrokCliUsageReport({
      status: "ok",
      plan: "Pro",
      period: "weekly",
      usedPercent: 50,
      resetsAt: null,
      payAsYouGo: { mode: "limited", usedCents: 1250, limitCents: 5000 },
      partialFailure: null,
    });
    expect(limited).toMatchObject({
      status: "available",
      balances: [
        {
          id: "pay_as_you_go",
          label: "Pay as you go",
          shortLabel: "PAYG",
          used: 12.5,
          remaining: 37.5,
          limit: 50,
          unit: "usd",
          tone: "ok",
        },
      ],
    });

    const unlimited = mapGrokCliUsageReport({
      status: "ok",
      plan: "Pro",
      period: "weekly",
      usedPercent: 25,
      resetsAt: null,
      payAsYouGo: { mode: "unlimited", usedCents: 420 },
      partialFailure: null,
    });
    expect(unlimited).toMatchObject({
      status: "available",
      balances: [
        {
          id: "pay_as_you_go",
          used: 4.2,
          remaining: null,
          limit: null,
          unit: "usd",
          tone: "default",
        },
      ],
      details: [{ id: "pay_as_you_go", label: "Pay as you go", value: "Unlimited" }],
    });

    const noPersonalLimit = mapGrokCliUsageReport({
      status: "ok",
      plan: "Enterprise",
      period: "monthly",
      usedPercent: 10,
      resetsAt: null,
      payAsYouGo: { mode: "noPersonalLimit" },
      partialFailure: null,
    });
    expect(noPersonalLimit).toMatchObject({
      status: "available",
      balances: [],
      details: [{ id: "pay_as_you_go", label: "Pay as you go", value: "No personal limit" }],
    });

    const unknown = mapGrokCliUsageReport({
      status: "ok",
      plan: "Pro",
      period: "weekly",
      usedPercent: 10,
      resetsAt: null,
      payAsYouGo: { mode: "unknown" },
      partialFailure: null,
    });
    expect(unknown).toMatchObject({
      status: "available",
      balances: [],
      details: [],
    });
  });

  it("includes partialFailure as a warning detail without hiding valid quota data", () => {
    const report = mapGrokCliUsageReport({
      status: "ok",
      plan: "Pro",
      period: "weekly",
      usedPercent: 30,
      resetsAt: "2027-01-08T00:00:00Z",
      payAsYouGo: null,
      partialFailure: "Could not read pay-as-you-go balance",
    });

    expect(report).toMatchObject({
      status: "available",
      windows: [expect.objectContaining({ id: "weekly", usedPct: 30 })],
      details: [
        {
          id: "partial_failure",
          label: "Warning",
          value: "Could not read pay-as-you-go balance",
          tone: "warning",
        },
      ],
    });
  });

  it("reports no_quota when status is ok but neither window nor balance is present", () => {
    const report = mapGrokCliUsageReport({
      status: "ok",
      plan: "Free",
      period: null,
      usedPercent: null,
      resetsAt: null,
      payAsYouGo: { mode: "disabled" },
      partialFailure: null,
    });

    expect(report).toEqual({
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: "Grok Build returned no usage quota for this account.",
      },
    });
  });

  it.each(["apiKey", "modelEndpoint", "selfMetered", "managedByTeam", "noBillingData"] as const)(
    "maps non-quota status %s to unavailable/no_quota",
    (status) => {
      const report = mapGrokCliUsageReport({
        status,
        plan: null,
        period: null,
        usedPercent: null,
        resetsAt: null,
        payAsYouGo: null,
        partialFailure: null,
      });

      expect(report).toMatchObject({
        status: "unavailable",
        problem: { kind: "no_quota", detail: expect.any(String) },
      });
    },
  );

  it("assigns distinct deterministic account keys per normalized GROK_HOME", async () => {
    const homeA = await makeTempDir("grok-home-a-");
    const homeB = await makeTempDir("grok-home-b-");
    const profile1 = path.join(homeA, "profile-1");
    const source = new GrokUsageSource();
    const registration = source.registration();

    const accountsA = await registration.discover({
      kind: "global",
      launch: makeLaunch("grok", { HOME: homeA, GROK_HOME: profile1 }),
    });
    const accountsANormalized = await registration.discover({
      kind: "global",
      launch: makeLaunch("grok", { HOME: homeA, GROK_HOME: `${profile1}${path.sep}.` }),
    });
    const accountsB = await registration.discover({
      kind: "session",
      provider: "grok",
      env: { HOME: homeB, GROK_HOME: path.join(homeB, "profile-2") },
      launch: makeLaunch("grok", { HOME: homeB, GROK_HOME: path.join(homeB, "profile-2") }),
    });

    expect(accountsA).toHaveLength(1);
    expect(accountsB).toHaveLength(1);
    expect(accountsA[0]!.key).not.toBe("default");
    expect(accountsA[0]!.key).not.toBe(accountsB[0]!.key);
    expect(accountsANormalized).toEqual(accountsA);
  });

  it("replaces previous launch env in place and keeps global and instance launches separate on the same GROK_HOME", async () => {
    const grokHome = await makeTempDir("grok-slots-");
    const seen: string[] = [];
    const registration = new GrokUsageSource({
      hasLogin: () => false,
      runUsage: async (launch) => {
        seen.push(launch.env.TEST_ROLE ?? "missing");
        return JSON.stringify({
          status: "ok",
          plan: "Free",
          period: null,
          usedPercent: 0,
          resetsAt: null,
          payAsYouGo: null,
          partialFailure: null,
        });
      },
    }).registration();

    const [globalFirst] = await registration.discover({
      kind: "global",
      launch: makeLaunch("grok", { GROK_HOME: grokHome, TEST_ROLE: "global-old" }),
    });
    const [globalSecond] = await registration.discover({
      kind: "global",
      launch: makeLaunch("grok", { GROK_HOME: grokHome, TEST_ROLE: "global-new" }),
    });
    expect(globalSecond).toEqual(globalFirst);

    const [instanceAccount] = await registration.discover({
      kind: "session",
      provider: "grok",
      env: { GROK_HOME: grokHome },
      instance: { id: "grok-api", label: "Grok API" },
      launch: makeLaunch("grok", { GROK_HOME: grokHome, TEST_ROLE: "instance-api" }),
    });
    expect(instanceAccount!.key).toBe(globalFirst!.key);
    expect(instanceAccount!.input).not.toEqual(globalFirst!.input);

    await registration.fetch(globalFirst!.input);
    await registration.fetch(instanceAccount!.input);
    expect(seen).toEqual(["global-new", "instance-api"]);

    // Re-discovering the instance without a launch or login clears its stale credentials.
    expect(
      await registration.discover({
        kind: "session",
        provider: "grok",
        env: { GROK_HOME: grokHome },
        instance: { id: "grok-api", label: "Grok API" },
      }),
    ).toEqual([]);
    await expect(registration.fetch(instanceAccount!.input)).rejects.toThrow(
      "Grok Build launch no longer exists",
    );
  });

  it("keeps live agent scopes without instance distinct when they share a GROK_HOME", async () => {
    const grokHome = await makeTempDir("grok-two-agents-");
    const registration = new GrokUsageSource({
      hasLogin: () => false,
      runUsage: async (launch) => {
        if (launch.env.XAI_API_KEY) {
          return JSON.stringify({
            status: "apiKey",
            plan: null,
            period: null,
            usedPercent: null,
            resetsAt: null,
            payAsYouGo: null,
            partialFailure: null,
          });
        }
        return JSON.stringify({
          status: "ok",
          plan: "Free",
          period: null,
          usedPercent: 10,
          resetsAt: null,
          payAsYouGo: null,
          partialFailure: null,
        });
      },
    }).registration();

    const [subscriptionAgent] = await registration.discover({
      kind: "session",
      provider: "grok",
      env: { GROK_HOME: grokHome },
      launch: makeLaunch("grok", { GROK_HOME: grokHome }),
    });
    const [apiKeyAgent] = await registration.discover({
      kind: "session",
      provider: "grok",
      env: { GROK_HOME: grokHome },
      launch: makeLaunch("grok", { GROK_HOME: grokHome, XAI_API_KEY: "test-key" }),
    });

    expect(apiKeyAgent!.key).toBe(subscriptionAgent!.key);
    expect(apiKeyAgent!.input).not.toEqual(subscriptionAgent!.input);
    expect(await registration.fetch(subscriptionAgent!.input)).toMatchObject({
      status: "available",
      planLabel: "Free",
    });
    expect(await registration.fetch(apiKeyAgent!.input)).toMatchObject({
      status: "unavailable",
      problem: { kind: "no_quota" },
    });
  });

  it("keeps 65+ distinct Grok homes live without evicting active reports", async () => {
    const baseDir = await makeTempDir("grok-many-homes-");
    const seenHomes: string[] = [];
    const registration = new GrokUsageSource({
      runUsage: async (launch) => {
        seenHomes.push(launch.env.GROK_HOME ?? "");
        return JSON.stringify({
          status: "ok",
          plan: "Free",
          period: null,
          usedPercent: 0,
          resetsAt: null,
          payAsYouGo: null,
          partialFailure: null,
        });
      },
    }).registration();

    const firstHome = path.join(baseDir, "home-0");
    const [first] = await registration.discover({
      kind: "session",
      provider: "grok",
      env: { GROK_HOME: firstHome },
      instance: { id: "inst-0", label: "Home 0" },
      launch: makeLaunch("grok", { GROK_HOME: firstHome }),
    });
    for (let index = 1; index <= 65; index += 1) {
      const home = path.join(baseDir, `home-${index}`);
      await registration.discover({
        kind: "session",
        provider: "grok",
        env: { GROK_HOME: home },
        instance: { id: `inst-${index}`, label: `Home ${index}` },
        launch: makeLaunch("grok", { GROK_HOME: home }),
      });
    }

    await registration.fetch(first!.input);
    expect(seenHomes).toEqual([firstHome]);
  });

  it("matches OpenCode sessions only for xai/ and grok/ models on a known GROK_HOME", async () => {
    const home = await makeTempDir("grok-opencode-");
    const grokHome = path.join(home, ".grok");
    const source = new GrokUsageSource({ hasLogin: () => false });
    const registration = source.registration();

    const globalAccounts = await registration.discover({
      kind: "global",
      launch: makeLaunch("grok", { HOME: home }),
    });
    expect(globalAccounts).toHaveLength(1);

    for (const model of ["xai/grok-4.7", "grok/grok-4.7"]) {
      const matched = await registration.discover({
        kind: "session",
        provider: "opencode",
        model,
        env: { HOME: home },
      });
      expect(matched).toHaveLength(1);
      expect(matched[0]!.key).toBe(globalAccounts[0]!.key);
    }

    const withExplicitGrokHome = await registration.discover({
      kind: "session",
      provider: "opencode",
      model: "xai/grok-4.7",
      env: { GROK_HOME: grokHome },
    });
    expect(withExplicitGrokHome).toHaveLength(1);
    expect(withExplicitGrokHome[0]!.key).toBe(globalAccounts[0]!.key);

    expect(
      await registration.discover({
        kind: "session",
        provider: "opencode",
        model: "openai/gpt-5",
        env: { HOME: home },
      }),
    ).toEqual([]);

    expect(
      await registration.discover({
        kind: "session",
        provider: "opencode",
        model: "xai/grok-4.7",
        env: { GROK_HOME: path.join(home, "other-grok-home") },
      }),
    ).toEqual([]);

    expect(
      await registration.discover({
        kind: "session",
        provider: "claude",
        model: "xai/grok-4.7",
        env: { HOME: home },
      }),
    ).toEqual([]);
  });

  it("discovers a cold OpenCode xai/ session before global discovery when auth.json exists", async () => {
    const grokHome = await makeTempDir("grok-cold-opencode-");
    await writeFile(path.join(grokHome, "auth.json"), "{}");
    const seenHomes: string[] = [];
    const registration = new GrokUsageSource({
      runUsage: async (launch) => {
        seenHomes.push(launch.env.GROK_HOME ?? "");
        return JSON.stringify({
          status: "ok",
          plan: "Free",
          period: null,
          usedPercent: 0,
          resetsAt: null,
          payAsYouGo: null,
          partialFailure: null,
        });
      },
    }).registration();

    const accounts = await registration.discover({
      kind: "session",
      provider: "opencode",
      model: "xai/grok-4.7",
      env: { GROK_HOME: grokHome },
    });
    expect(accounts).toHaveLength(1);
    const report = await registration.fetch(accounts[0]!.input);
    expect(report).toMatchObject({ status: "available", planLabel: "Free" });
    expect(seenHomes).toEqual([grokHome]);

    const missingLoginHome = await makeTempDir("grok-no-login-");
    expect(
      await registration.discover({
        kind: "session",
        provider: "opencode",
        model: "xai/grok-4.7",
        env: { GROK_HOME: missingLoginHome },
      }),
    ).toEqual([]);
  });

  it("surfaces the install hint for an existing login when launch is unresolved, and hides cards with no login", async () => {
    const loginHome = await makeTempDir("grok-missing-bin-login-");
    const emptyHome = await makeTempDir("grok-missing-bin-empty-");
    const originalGrokHome = process.env.GROK_HOME;

    try {
      process.env.GROK_HOME = emptyHome;
      const emptyRegistration = new GrokUsageSource().registration();
      expect(await emptyRegistration.discover({ kind: "global" })).toEqual([]);

      process.env.GROK_HOME = loginHome;
      await writeFile(path.join(loginHome, "auth.json"), "{}");
      const registration = new GrokUsageSource({
        runUsage: async () => {
          const error = new Error("spawn grok ENOENT") as NodeJS.ErrnoException;
          error.code = "ENOENT";
          throw error;
        },
      }).registration();
      const [account] = await registration.discover({ kind: "global" });
      expect(account).toBeDefined();
      expect(await registration.fetch(account!.input)).toMatchObject({
        status: "error",
        error: expect.stringContaining("not found"),
      });
    } finally {
      if (originalGrokHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = originalGrokHome;
    }
  });

  it("executes grok with --no-auto-update usage --json and preserves GROK_HOME and GROK_DISABLE_AUTOUPDATER=1", async () => {
    const grokHome = await makeTempDir("grok-run-home-");
    const fake = await writeFakeGrok({
      stdout: JSON.stringify({
        status: "ok",
        plan: "Free",
        period: null,
        usedPercent: 0.0,
        resetsAt: "2027-01-25T11:25:55Z",
        payAsYouGo: { mode: "disabled" },
        partialFailure: null,
      }),
    });

    const source = new GrokUsageSource();
    const registration = source.registration();
    const [account] = await registration.discover({
      kind: "global",
      launch: makeLaunch(fake.command, { GROK_HOME: grokHome }, fake.args),
    });

    const report = await registration.fetch(account!.input);
    expect(report).toMatchObject({
      status: "available",
      planLabel: "Free",
      windows: [expect.objectContaining({ id: "included", usedPct: 0, remainingPct: 100 })],
    });

    const invocation = JSON.parse(await readFile(fake.logPath, "utf8"));
    expect(invocation).toEqual({
      argv: ["--no-auto-update", "usage", "--json"],
      grokHome,
      disableAutoUpdater: "1",
    });
  });

  it("maps unauthenticated CLI exit to a clear error with grok login hint", async () => {
    const grokHome = await makeTempDir("grok-unauth-");
    const fake = await writeFakeGrok({
      exitCode: 1,
      stderr: "Error: Not signed in. Run `grok login`.\n",
    });

    const registration = new GrokUsageSource().registration();
    const [account] = await registration.discover({
      kind: "global",
      launch: makeLaunch(fake.command, { GROK_HOME: grokHome }, fake.args),
    });

    const report = await registration.fetch(account!.input);
    expect(report).toMatchObject({
      status: "error",
      error: expect.stringContaining("grok login"),
    });
  });

  it("maps missing binary (ENOENT) and pre-2.0 CLI errors cleanly", async () => {
    const grokHome = await makeTempDir("grok-errors-");
    const missingRegistration = new GrokUsageSource().registration();
    const [missingAccount] = await missingRegistration.discover({
      kind: "global",
      launch: makeLaunch(path.join(grokHome, "does-not-exist-grok"), { GROK_HOME: grokHome }),
    });
    expect(await missingRegistration.fetch(missingAccount!.input)).toMatchObject({
      status: "error",
      error: expect.stringContaining("not found"),
    });

    const oldCli = await writeFakeGrok({
      exitCode: 2,
      stderr: "error: unexpected argument 'usage' found\n",
    });
    const oldRegistration = new GrokUsageSource().registration();
    const [oldAccount] = await oldRegistration.discover({
      kind: "global",
      launch: makeLaunch(oldCli.command, { GROK_HOME: grokHome }, oldCli.args),
    });
    expect(await oldRegistration.fetch(oldAccount!.input)).toMatchObject({
      status: "error",
      error: expect.stringContaining("grok update --channel unified"),
    });
  });
});
