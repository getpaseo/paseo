import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

async function signIn(grokHome: string): Promise<string> {
  await mkdir(grokHome, { recursive: true });
  await writeFile(path.join(grokHome, "auth.json"), "{}");
  return grokHome;
}

async function makeSignedInHome(prefix: string): Promise<string> {
  return signIn(await makeTempDir(prefix));
}

const FREE_USAGE = JSON.stringify({
  status: "ok",
  plan: "Free",
  period: null,
  usedPercent: 0,
  resetsAt: null,
  payAsYouGo: null,
  partialFailure: null,
});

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

  it("accepts null pay-as-you-go cents", () => {
    const report = mapGrokCliUsageReport({
      status: "ok",
      plan: "Pro",
      period: "weekly",
      usedPercent: 10,
      payAsYouGo: { mode: "unlimited", usedCents: null, limitCents: null },
    });

    expect(report).toMatchObject({
      status: "available",
      balances: [],
      details: [{ id: "pay_as_you_go", label: "Pay as you go", value: "Unlimited" }],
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
    const profile1 = await signIn(path.join(homeA, "profile-1"));
    await signIn(path.join(homeB, "profile-2"));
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
    const grokHome = await makeSignedInHome("grok-slots-");
    const seen: string[] = [];
    const registration = new GrokUsageSource({
      runUsage: async (launch) => {
        seen.push(launch.env.TEST_ROLE ?? "missing");
        return FREE_USAGE;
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
      instance: { id: "grok-work", label: "Grok Work" },
      launch: makeLaunch("grok", { GROK_HOME: grokHome, TEST_ROLE: "instance" }),
    });
    expect(instanceAccount!.key).toBe(globalFirst!.key);
    expect(instanceAccount!.input).not.toEqual(globalFirst!.input);

    await registration.fetch(globalFirst!.input);
    await registration.fetch(instanceAccount!.input);
    expect(seen).toEqual(["global-new", "instance"]);
  });

  it("keeps live agent scopes without instance distinct when they share a GROK_HOME", async () => {
    const grokHome = await makeSignedInHome("grok-two-agents-");
    const seen: string[] = [];
    const registration = new GrokUsageSource({
      runUsage: async (launch) => {
        seen.push(launch.env.TEST_ROLE ?? "missing");
        return FREE_USAGE;
      },
    }).registration();
    const discoverAgent = (role: string) =>
      registration.discover({
        kind: "session",
        provider: "grok",
        env: { GROK_HOME: grokHome },
        launch: makeLaunch("grok", { GROK_HOME: grokHome, TEST_ROLE: role }),
      });

    const [first] = await discoverAgent("first");
    const [second] = await discoverAgent("second");

    expect(second!.key).toBe(first!.key);
    await registration.fetch(first!.input);
    await registration.fetch(second!.input);
    expect(seen).toEqual(["first", "second"]);
  });

  it("offers nothing on a signed-out host, even when the Grok CLI resolves", async () => {
    const home = await makeTempDir("grok-signed-out-");
    const registration = new GrokUsageSource({ baseEnv: { HOME: home } }).registration();
    const launch = makeLaunch("grok", { HOME: home });

    expect(await registration.discover({ kind: "global", launch })).toEqual([]);
    expect(await registration.discover({ kind: "global" })).toEqual([]);
    expect(
      await registration.discover({
        kind: "session",
        provider: "grok",
        env: { HOME: home },
        launch,
      }),
    ).toEqual([]);
    expect(
      await registration.discover({
        kind: "session",
        provider: "opencode",
        model: "xai/grok-4.7",
        env: { HOME: home },
      }),
    ).toEqual([]);
  });

  it.each(["GROK_AUTH", "GROK_AUTH_PATH"])("counts a %s sign-in as a login", async (envKey) => {
    const home = await makeTempDir("grok-env-login-");
    const signInFile = path.join(home, "sign-in.json");
    await writeFile(signInFile, "{}");
    const registration = new GrokUsageSource().registration();

    const accounts = await registration.discover({
      kind: "global",
      launch: makeLaunch("grok", { HOME: home, [envKey]: signInFile }),
    });

    expect(accounts).toHaveLength(1);
  });

  it("reports a sign-out on refresh, then drops the card and OpenCode's use of it", async () => {
    const grokHome = await makeSignedInHome("grok-sign-out-");
    const registration = new GrokUsageSource({
      baseEnv: {},
      runUsage: async () => {
        throw Object.assign(new Error("Command failed"), { stderr: "Error: Not signed in." });
      },
    }).registration();
    const launch = makeLaunch("grok", { GROK_HOME: grokHome });
    const [account] = await registration.discover({ kind: "global", launch });

    await rm(path.join(grokHome, "auth.json"));

    expect(await registration.fetch(account!.input)).toMatchObject({
      status: "error",
      error: expect.stringContaining("not signed in"),
    });
    expect(
      await registration.discover({
        kind: "session",
        provider: "opencode",
        model: "xai/grok-4.7",
        env: { GROK_HOME: grokHome },
      }),
    ).toEqual([]);
    expect(await registration.discover({ kind: "global", launch })).toEqual([]);
    await expect(registration.fetch(account!.input)).rejects.toThrow(
      "Grok Build launch no longer exists",
    );
  });

  it.each(["XAI_API_KEY", "GROK_CODE_XAI_API_KEY", "GROK_AGENT_HOST_MODEL_ENDPOINT"])(
    "leaves a signed-in GROK_HOME alone for a %s launch",
    async (envKey) => {
      const grokHome = await makeSignedInHome("grok-non-subscription-");
      const env = { GROK_HOME: grokHome, [envKey]: "test-value" };
      const launch = makeLaunch("grok", env);
      const registration = new GrokUsageSource({ baseEnv: {} }).registration();

      expect(await registration.discover({ kind: "global", launch })).toEqual([]);
      expect(
        await registration.discover({ kind: "session", provider: "grok", env, launch }),
      ).toEqual([]);
      expect(
        await registration.discover({
          kind: "session",
          provider: "grok",
          env,
          instance: { id: "grok-api", label: "Grok API" },
          launch,
        }),
      ).toEqual([]);
      expect(
        await registration.discover({
          kind: "session",
          provider: "opencode",
          model: "xai/grok-4.7",
          env,
        }),
      ).toEqual([]);
    },
  );

  it("keeps a subscription agent's report fetchable after an API-key agent shares its GROK_HOME", async () => {
    const grokHome = await makeSignedInHome("grok-shared-opencode-");
    const registration = new GrokUsageSource({
      baseEnv: {},
      runUsage: async () => FREE_USAGE,
    }).registration();
    const discoverAgent = (env: Record<string, string>) =>
      registration.discover({ kind: "session", provider: "opencode", model: "xai/grok-4.7", env });
    const [subscription] = await discoverAgent({ GROK_HOME: grokHome });

    expect(await discoverAgent({ GROK_HOME: grokHome, XAI_API_KEY: "test-value" })).toEqual([]);

    expect(await registration.fetch(subscription!.input)).toMatchObject({ status: "available" });
  });

  it("does not lend the daemon's GROK_AUTH to a session's signed-out GROK_HOME", async () => {
    const grokHome = await makeTempDir("grok-other-home-");
    const registration = new GrokUsageSource({
      baseEnv: { GROK_AUTH: "daemon-login" },
    }).registration();

    expect(
      await registration.discover({
        kind: "session",
        provider: "opencode",
        model: "xai/grok-4.7",
        env: { GROK_HOME: grokHome },
      }),
    ).toEqual([]);
  });

  it("fetches each launchless session with its own sign-in", async () => {
    const grokHome = await makeTempDir("grok-session-sign-in-");
    const seen: Array<string | undefined> = [];
    const registration = new GrokUsageSource({
      baseEnv: { GROK_AUTH: "daemon-login" },
      runUsage: async (launch) => {
        seen.push(launch.env.GROK_AUTH);
        return FREE_USAGE;
      },
    }).registration();
    const discoverAgent = (login: string) =>
      registration.discover({
        kind: "session",
        provider: "opencode",
        model: "xai/grok-4.7",
        env: { GROK_HOME: grokHome, GROK_AUTH: login },
      });

    const [first] = await discoverAgent("first-login");
    const [second] = await discoverAgent("second-login");

    await registration.fetch(first!.input);
    await registration.fetch(second!.input);
    expect(seen).toEqual(["first-login", "second-login"]);
  });

  it.each(["GROK_AUTH", "GROK_AUTH_PATH"])(
    "tells logins on one GROK_HOME apart by their %s",
    async (envKey) => {
      const grokHome = await makeTempDir("grok-sign-ins-");
      const work = path.join(grokHome, "work.json");
      const personal = path.join(grokHome, "personal.json");
      await Promise.all([writeFile(work, "{}"), writeFile(personal, "{}")]);
      const registration = new GrokUsageSource().registration();
      const keyFor = async (id: string, login: string) => {
        const env = { GROK_HOME: grokHome, [envKey]: login };
        const [account] = await registration.discover({
          kind: "session",
          provider: "grok",
          env,
          instance: { id, label: id },
          launch: makeLaunch("grok", env),
        });
        return account!.key;
      };

      const workKey = await keyFor("work", work);

      expect(await keyFor("personal", personal)).not.toBe(workKey);
      expect(await keyFor("work-again", work)).toBe(workKey);
    },
  );

  it.each(["GROK_AUTH", "GROK_AUTH_PATH"])(
    "keeps OpenCode on its own login when the Grok provider brings a %s",
    async (envKey) => {
      const grokHome = await makeSignedInHome("grok-provider-sign-in-");
      const separateFile = path.join(grokHome, "work.json");
      await writeFile(separateFile, "{}");
      const seen: Array<string | undefined> = [];
      const registration = new GrokUsageSource({
        baseEnv: {},
        runUsage: async (launch) => {
          seen.push(launch.env[envKey]);
          return FREE_USAGE;
        },
      }).registration();
      const [opencode] = await registration.discover({
        kind: "session",
        provider: "opencode",
        model: "xai/grok-4.7",
        env: { GROK_HOME: grokHome },
      });
      await registration.fetch(opencode!.input);

      const [provider] = await registration.discover({
        kind: "global",
        launch: makeLaunch("grok", { GROK_HOME: grokHome, [envKey]: separateFile }),
      });

      expect(provider!.key).not.toBe(opencode!.key);
      await registration.fetch(opencode!.input);
      expect(seen).toEqual([undefined, undefined]);
    },
  );

  it("refuses to fetch a report whose provider has since moved to another GROK_HOME", async () => {
    const before = await makeSignedInHome("grok-before-");
    const after = await makeSignedInHome("grok-after-");
    const registration = new GrokUsageSource({ runUsage: async () => FREE_USAGE }).registration();
    const discoverIn = (grokHome: string) =>
      registration.discover({
        kind: "session",
        provider: "grok",
        env: { GROK_HOME: grokHome },
        instance: { id: "grok-work", label: "Grok Work" },
        launch: makeLaunch("grok", { GROK_HOME: grokHome }),
      });
    const [stale] = await discoverIn(before);

    await discoverIn(after);

    await expect(registration.fetch(stale!.input)).rejects.toThrow(
      "Grok Build launch no longer exists",
    );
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

    const firstHome = await signIn(path.join(baseDir, "home-0"));
    const [first] = await registration.discover({
      kind: "session",
      provider: "grok",
      env: { GROK_HOME: firstHome },
      instance: { id: "inst-0", label: "Home 0" },
      launch: makeLaunch("grok", { GROK_HOME: firstHome }),
    });
    for (let index = 1; index <= 65; index += 1) {
      const home = await signIn(path.join(baseDir, `home-${index}`));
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

  it("matches OpenCode sessions only for xai/ and grok/ models on a signed-in GROK_HOME", async () => {
    const home = await makeTempDir("grok-opencode-");
    const grokHome = await signIn(path.join(home, ".grok"));
    const registration = new GrokUsageSource({ baseEnv: { HOME: home } }).registration();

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
    const grokHome = await makeSignedInHome("grok-cold-opencode-");
    const seenHomes: string[] = [];
    const registration = new GrokUsageSource({
      baseEnv: {},
      runUsage: async (launch) => {
        seenHomes.push(launch.env.GROK_HOME ?? "");
        return FREE_USAGE;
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

  it("surfaces the install hint for an existing login when launch is unresolved", async () => {
    const grokHome = await makeSignedInHome("grok-missing-bin-login-");
    const registration = new GrokUsageSource({
      baseEnv: { GROK_HOME: grokHome },
      runUsage: async () => {
        throw Object.assign(new Error("spawn grok ENOENT"), { code: "ENOENT" });
      },
    }).registration();

    const [account] = await registration.discover({ kind: "global" });

    expect(await registration.fetch(account!.input)).toMatchObject({
      status: "error",
      error: expect.stringContaining("not found"),
    });
  });

  it("executes grok with --no-auto-update usage --json and preserves GROK_HOME and GROK_DISABLE_AUTOUPDATER=1", async () => {
    const grokHome = await makeSignedInHome("grok-run-home-");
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
    const grokHome = await makeSignedInHome("grok-unauth-");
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

  it.each(["usage", "--no-auto-update"])(
    "asks to upgrade a CLI that rejects %s",
    async (argument) => {
      const grokHome = await makeSignedInHome("grok-old-cli-");
      const oldCli = await writeFakeGrok({
        exitCode: 2,
        stderr: `error: unexpected argument '${argument}' found\n`,
      });
      const registration = new GrokUsageSource().registration();
      const [account] = await registration.discover({
        kind: "global",
        launch: makeLaunch(oldCli.command, { GROK_HOME: grokHome }, oldCli.args),
      });

      expect(await registration.fetch(account!.input)).toMatchObject({
        status: "error",
        error: expect.stringContaining("grok update --channel unified"),
      });
    },
  );

  it("maps a missing binary (ENOENT) cleanly", async () => {
    const grokHome = await makeSignedInHome("grok-errors-");
    const missingRegistration = new GrokUsageSource().registration();
    const [missingAccount] = await missingRegistration.discover({
      kind: "global",
      launch: makeLaunch(path.join(grokHome, "does-not-exist-grok"), { GROK_HOME: grokHome }),
    });
    expect(await missingRegistration.fetch(missingAccount!.input)).toMatchObject({
      status: "error",
      error: expect.stringContaining("not found"),
    });
  });
});
