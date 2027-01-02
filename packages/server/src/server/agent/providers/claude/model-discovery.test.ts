import { ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SDKControlInitializeResponse } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTempDir } from "../../../../test-utils/temp-dir.js";
import {
  CLAUDE_DISCOVERY_WAIT_MS,
  type ClaudeDiscoveryResult,
  discoverClaudeModels,
  killExitingClaudeModelDiscoveries,
  parseClaudeInitializationResult,
} from "./model-discovery.js";
import { MAX_CLAUDE_STDERR_CHARS } from "./query.js";

type MockInitResponse = Partial<SDKControlInitializeResponse> & Record<string, unknown>;

class ControlledClaudeProcess extends ChildProcess {
  readonly signals: string[] = [];
  override exitCode: number | null = null;
  override signalCode: NodeJS.Signals | null = null;
  private readonly exitOnSignals: ReadonlySet<string>;

  constructor(options: { exitOnSignals?: readonly string[] } = {}) {
    super();
    this.exitOnSignals = new Set(options.exitOnSignals ?? ["SIGTERM", "SIGKILL"]);
  }

  override kill(signal?: NodeJS.Signals | number): boolean {
    const label = String(signal ?? "SIGTERM");
    this.signals.push(label);
    if (this.exitOnSignals.has(label)) {
      const exitSignal: NodeJS.Signals = typeof signal === "string" ? signal : "SIGTERM";
      this.signalCode = exitSignal;
      this.emit("exit", null, exitSignal);
    }
    return true;
  }

  exitOnItsOwn(code = 0): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

interface ChildDiscoveryHandle {
  child: ControlledClaudeProcess;
  opened: Promise<void>;
  result: Promise<ClaudeDiscoveryResult>;
  state: {
    cwd: string | undefined;
    closed: boolean;
    inputEnded: boolean;
  };
}

async function recordInputEnd(
  prompt: AsyncIterable<unknown>,
  state: ChildDiscoveryHandle["state"],
): Promise<void> {
  await prompt[Symbol.asyncIterator]().next();
  state.inputEnded = true;
}

function readFirstLine(child: ChildProcess): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const stdout = child.stdout;
    if (!stdout) {
      reject(new Error("Expected child stdout stream"));
      return;
    }
    let buffer = "";
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline !== -1) {
        resolve(buffer.slice(0, newline).trim());
      }
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      reject(new Error(`child exited prematurely with code ${code}`));
    });
  });
}

function startChildDiscovery(
  options: {
    exitOnSignals?: readonly string[];
    signal?: AbortSignal;
    initializationResult?: () => Promise<MockInitResponse>;
  } = {},
): ChildDiscoveryHandle {
  const child = new ControlledClaudeProcess({ exitOnSignals: options.exitOnSignals });
  const state: ChildDiscoveryHandle["state"] = {
    cwd: undefined,
    closed: false,
    inputEnded: false,
  };
  let markOpened!: () => void;
  const opened = new Promise<void>((resolve) => {
    markOpened = resolve;
  });
  const result = discoverClaudeModels(
    { resolveBinary: async () => "/claude", env: {}, signal: options.signal },
    (input, context) => {
      state.cwd = input.options.cwd;
      markOpened();
      if (typeof input.prompt === "string") throw new Error("unexpected inference prompt");
      void recordInputEnd(input.prompt, state);
      context.onChildProcess?.(child);
      return {
        initializationResult:
          options.initializationResult ?? (() => new Promise<MockInitResponse>(() => {})),
        close: () => {
          state.closed = true;
        },
      };
    },
  );
  return { child, opened, result, state };
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function assertPrivateTempDiscoveryCwd(cwd: string | undefined): Promise<string> {
  if (typeof cwd !== "string") {
    throw new Error("Expected discovery query options.cwd to be set");
  }
  const resolvedCwd = path.resolve(cwd);
  expect(resolvedCwd).not.toBe(path.resolve(os.homedir()));
  expect(path.dirname(resolvedCwd)).toBe(path.resolve(os.tmpdir()));

  const stats = await fs.stat(resolvedCwd);
  expect(stats.isDirectory()).toBe(true);
  if (process.platform !== "win32") {
    expect(stats.mode & 0o777).toBe(0o700);
  }
  return resolvedCwd;
}

async function writeScrubArtifacts(dir: string): Promise<void> {
  await fs.writeFile(path.join(dir, "package.json"), "");
  await fs.writeFile(path.join(dir, "pnpm-lock.yaml"), "");
  await fs.mkdir(path.join(dir, "node_modules", ".bin"), { recursive: true });
}

describe("parseClaudeInitializationResult", () => {
  it("extracts version, apiProvider, fast_mode_disabled_reason, and typed + untyped model fields", () => {
    const opusRow = {
      value: "default",
      resolvedModel: "claude-opus-5-6",
      displayName: "Default (recommended)",
      description: "Opus 5.6 · Latest",
      overflow: false,
      supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      supportsAdaptiveThinking: true,
      supportsFastMode: false,
      supportsAutoMode: true,
      supportsThinkingOff: false,
    };
    const legacyRow = {
      value: "claude-opus-4-8",
      displayName: "Opus 4.8",
      description: "Previous release",
      overflow: true,
      supportsFastMode: true,
      supportsThinkingOff: true,
    };
    const parsed = parseClaudeInitializationResult({
      claude_code_version: " 2.1.354 ",
      account: { apiProvider: "firstParty" },
      fast_mode_disabled_reason: "disabled_by_env",
      models: [
        { ...opusRow, supportedEffortLevels: [...opusRow.supportedEffortLevels, "bogus"] },
        legacyRow,
        { value: "   ", displayName: "Blank value" },
        null,
      ],
    });
    expect(parsed).toEqual({
      claudeCodeVersion: "2.1.354",
      apiProvider: "firstParty",
      fastModeDisabledReason: "disabled_by_env",
      models: [opusRow, legacyRow],
    });
  });

  it("ignores non-object payloads and malformed optional fields", () => {
    expect(parseClaudeInitializationResult(null)).toEqual({ models: [] });
    expect(parseClaudeInitializationResult("invalid")).toEqual({ models: [] });
    expect(
      parseClaudeInitializationResult({
        claude_code_version: "   ",
        account: { apiProvider: 42 },
        fast_mode_disabled_reason: "",
        models: [
          {
            value: "claude-opus-5-6",
            overflow: "yes",
            supportsThinkingOff: 1,
            supportedEffortLevels: ["invalid"],
          },
        ],
      }),
    ).toEqual({
      models: [{ value: "claude-opus-5-6", displayName: "", description: "" }],
    });
  });
});

describe("discoverClaudeModels", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await killExitingClaudeModelDiscoveries();
  });

  it("uses a private temp directory instead of homedir and removes it after completion", async () => {
    let safeCwd: string | undefined;
    let closed = false;

    const discovery = await discoverClaudeModels(
      {
        resolveBinary: async () => "/claude",
        env: { CLAUDE_CONFIG_DIR: "/provider-config" },
        runtimeSettings: { env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } },
      },
      (input, context) => {
        expect(input.options).toMatchObject({
          pathToClaudeCodeExecutable: "/claude",
          env: { CLAUDE_CONFIG_DIR: "/provider-config", CLAUDE_CODE_SAFE_MODE: "1" },
          persistSession: false,
          tools: [],
          settingSources: ["user"],
          settings: { disableAllHooks: true },
        });
        expect(input.options.strictMcpConfig).toBeUndefined();
        expect(input.options.mcpServers).toBeUndefined();
        expect(context.runtimeSettings).toEqual({
          env: { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" },
        });
        expect(context.launchEnv).toEqual({ CLAUDE_CODE_SAFE_MODE: "1" });
        const cwd = input.options.cwd;
        return {
          initializationResult: async () => {
            safeCwd = await assertPrivateTempDiscoveryCwd(cwd);
            await writeScrubArtifacts(safeCwd);
            return {
              claude_code_version: "2.1.354",
              account: { apiProvider: "firstParty" },
              models: [
                {
                  value: "sonnet",
                  resolvedModel: "claude-sonnet-4-6",
                  displayName: "Sonnet",
                  description: "",
                },
              ],
            };
          },
          close: () => {
            closed = true;
          },
        };
      },
    );

    expect(discovery).toEqual({
      claudeCodeVersion: "2.1.354",
      apiProvider: "firstParty",
      models: [
        {
          value: "sonnet",
          resolvedModel: "claude-sonnet-4-6",
          displayName: "Sonnet",
          description: "",
        },
      ],
    });
    expect(closed).toBe(true);
    if (!safeCwd) throw new Error("Expected safeCwd to be captured");
    await expect(pathExists(safeCwd)).resolves.toBe(false);
  });

  it("keeps the temporary cwd alive while a child finishes after answering and removes it on exit", async () => {
    vi.useFakeTimers();
    const { child, result, state } = startChildDiscovery({
      initializationResult: async () => ({ models: [] }),
    });

    await expect(result).resolves.toEqual({ models: [] });
    await vi.advanceTimersByTimeAsync(0);
    const safeCwd = await assertPrivateTempDiscoveryCwd(state.cwd);
    await writeScrubArtifacts(safeCwd);

    expect(state.inputEnded).toBe(true);
    expect(state.closed).toBe(false);
    expect(child.signals).toEqual([]);
    await expect(pathExists(safeCwd)).resolves.toBe(true);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(child.signals).toEqual([]);
    await expect(pathExists(safeCwd)).resolves.toBe(true);

    child.exitOnItsOwn();
    expect(state.closed).toBe(true);
    expect(child.signals).toEqual([]);

    await killExitingClaudeModelDiscoveries();
    await expect(pathExists(safeCwd)).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(child.signals).toEqual([]);
  });

  it("removes the temporary cwd only after the 60s grace timeout force-reaps a stalled child", async () => {
    vi.useFakeTimers();
    const { child, opened, result, state } = startChildDiscovery({ exitOnSignals: ["SIGKILL"] });
    const settled = expect(result).rejects.toThrow("Claude model discovery timed out");
    await opened;

    await vi.advanceTimersByTimeAsync(CLAUDE_DISCOVERY_WAIT_MS);
    await settled;

    const safeCwd = await assertPrivateTempDiscoveryCwd(state.cwd);
    await writeScrubArtifacts(safeCwd);
    expect(state.closed).toBe(false);
    expect(child.signals).toEqual([]);
    await expect(pathExists(safeCwd)).resolves.toBe(true);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(child.signals).toEqual([]);
    await expect(pathExists(safeCwd)).resolves.toBe(true);

    // SIGTERM is ignored by the child, so cleanup waits until SIGKILL reaps it.
    await vi.advanceTimersByTimeAsync(1);
    expect(state.closed).toBe(true);
    expect(child.signals).toEqual(["SIGTERM"]);
    await expect(pathExists(safeCwd)).resolves.toBe(true);

    await vi.advanceTimersByTimeAsync(199);
    expect(child.signals).toEqual(["SIGTERM"]);
    await expect(pathExists(safeCwd)).resolves.toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);

    await killExitingClaudeModelDiscoveries();
    await expect(pathExists(safeCwd)).resolves.toBe(false);
  });

  it("removes the temporary cwd when daemon shutdown reaps a still-running discovery child", async () => {
    vi.useFakeTimers();
    const { child, opened, result, state } = startChildDiscovery();
    const settled = expect(result).rejects.toThrow("Claude model discovery timed out");
    await opened;

    await vi.advanceTimersByTimeAsync(CLAUDE_DISCOVERY_WAIT_MS);
    await settled;

    const safeCwd = await assertPrivateTempDiscoveryCwd(state.cwd);
    await writeScrubArtifacts(safeCwd);
    await expect(pathExists(safeCwd)).resolves.toBe(true);

    await killExitingClaudeModelDiscoveries();
    expect(state.closed).toBe(true);
    expect(child.signals).toEqual(["SIGTERM"]);
    await expect(pathExists(safeCwd)).resolves.toBe(false);
  });

  it("cleans up the temporary cwd after cancellation and handles live children through grace exit", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const failure = new Error("refresh canceled");
    const { child, result, state } = startChildDiscovery({
      signal: controller.signal,
      initializationResult: () => {
        controller.abort(failure);
        return new Promise<MockInitResponse>(() => {});
      },
    });

    await expect(result).rejects.toBe(failure);
    const safeCwd = await assertPrivateTempDiscoveryCwd(state.cwd);
    await writeScrubArtifacts(safeCwd);
    expect(state.closed).toBe(false);
    expect(child.signals).toEqual([]);
    await expect(pathExists(safeCwd)).resolves.toBe(true);

    child.exitOnItsOwn();
    expect(state.closed).toBe(true);
    await killExitingClaudeModelDiscoveries();
    await expect(pathExists(safeCwd)).resolves.toBe(false);
  });

  it("terminates a spawned child before removing the temporary cwd if opening the query throws", async () => {
    const child = new ControlledClaudeProcess();
    let capturedCwd: string | undefined;
    let cwdExistedAtKill: boolean | undefined;

    const originalKill = child.kill.bind(child);
    child.kill = (signal?: NodeJS.Signals | number) => {
      cwdExistedAtKill = capturedCwd !== undefined && existsSync(capturedCwd);
      return originalKill(signal);
    };

    await expect(
      discoverClaudeModels({ resolveBinary: async () => "/claude", env: {} }, (input, context) => {
        capturedCwd = input.options.cwd;
        context.onChildProcess?.(child);
        throw new Error("Claude process was spawned without stdio streams");
      }),
    ).rejects.toThrow("Claude process was spawned without stdio streams");

    expect(child.signals).toEqual(["SIGTERM"]);
    expect(cwdExistedAtKill).toBe(true);
    if (typeof capturedCwd !== "string") throw new Error("Expected capturedCwd to be a string");
    const resolvedCwd = path.resolve(capturedCwd);
    expect(resolvedCwd).not.toBe(path.resolve(os.homedir()));
    expect(path.dirname(resolvedCwd)).toBe(path.resolve(os.tmpdir()));
    await expect(pathExists(resolvedCwd)).resolves.toBe(false);
  });

  it("isolates concurrent discoveries in distinct private directories cleaned independently", async () => {
    let resolveFirst!: (value: MockInitResponse) => void;
    let resolveSecond!: (value: MockInitResponse) => void;

    const first = startChildDiscovery({
      initializationResult: () =>
        new Promise<MockInitResponse>((resolve) => {
          resolveFirst = resolve;
        }),
    });
    const second = startChildDiscovery({
      initializationResult: () =>
        new Promise<MockInitResponse>((resolve) => {
          resolveSecond = resolve;
        }),
    });

    await Promise.all([first.opened, second.opened]);

    const safeCwd1 = await assertPrivateTempDiscoveryCwd(first.state.cwd);
    const safeCwd2 = await assertPrivateTempDiscoveryCwd(second.state.cwd);
    expect(safeCwd1).not.toBe(safeCwd2);

    await writeScrubArtifacts(safeCwd1);
    await writeScrubArtifacts(safeCwd2);

    resolveFirst({ models: [] });
    await expect(first.result).resolves.toEqual({ models: [] });
    first.child.exitOnItsOwn();
    await killExitingClaudeModelDiscoveries();

    await expect(pathExists(safeCwd1)).resolves.toBe(false);
    await expect(pathExists(safeCwd2)).resolves.toBe(true);
    await expect(pathExists(path.join(safeCwd2, "package.json"))).resolves.toBe(true);
    expect(second.child.signals).toEqual([]);

    resolveSecond({ models: [] });
    await expect(second.result).resolves.toEqual({ models: [] });
    await expect(pathExists(safeCwd2)).resolves.toBe(true);

    second.child.exitOnItsOwn();
    await killExitingClaudeModelDiscoveries();
    await expect(pathExists(safeCwd2)).resolves.toBe(false);
  });

  it("isolates a real child process writing package.json in cwd and cleans up after it exits", async () => {
    let capturedCwd: string | undefined;
    let realChild: ChildProcess | undefined;
    let reportedChildCwd = "";

    const discovery = await discoverClaudeModels(
      { resolveBinary: async () => "/claude", env: {} },
      (input, context) => {
        capturedCwd = input.options.cwd;
        return {
          initializationResult: async () => {
            const safeCwd = await assertPrivateTempDiscoveryCwd(capturedCwd);
            const script = [
              'const fs = require("node:fs");',
              'fs.writeFileSync("package.json", "");',
              'process.stdout.write(process.cwd() + "\\n");',
              "process.stdin.resume();",
              'process.stdin.on("end", () => process.exit(0));',
            ].join(" ");
            const child = spawn(process.execPath, ["-e", script], {
              cwd: safeCwd,
              stdio: ["pipe", "pipe", "pipe"],
            });
            realChild = child;
            context.onChildProcess?.(child);
            reportedChildCwd = await readFirstLine(child);
            return { models: [] };
          },
          close: () => {},
        };
      },
    );

    expect(discovery).toEqual({ models: [] });
    const safeCwd = await assertPrivateTempDiscoveryCwd(capturedCwd);
    expect(await fs.realpath(reportedChildCwd)).toBe(await fs.realpath(safeCwd));
    await expect(pathExists(path.join(safeCwd, "package.json"))).resolves.toBe(true);

    if (!realChild || !realChild.stdin) {
      throw new Error("Expected real child process with stdin");
    }
    const exited = new Promise<void>((resolve) => {
      realChild?.once("exit", () => resolve());
    });
    realChild.stdin.end();
    await exited;

    await killExitingClaudeModelDiscoveries();
    await expect(pathExists(safeCwd)).resolves.toBe(false);
  });

  it("discovers models with CLAUDE_CODE_SAFE_MODE=1 without passing --strict-mcp-config", async () => {
    const tempDir = await createTempDir("paseo-fake-claude-discovery-");
    const fakeClaude = path.join(tempDir, "fake-claude.mjs");
    await fs.writeFile(
      fakeClaude,
      [
        'import { createInterface } from "node:readline";',
        'if (process.argv.includes("--strict-mcp-config")) {',
        '  process.stderr.write("You cannot use --strict-mcp-config when an enterprise MCP config is present\\n", () => process.exit(1));',
        '} else if (process.env.CLAUDE_CODE_SAFE_MODE !== "1") {',
        '  process.stderr.write("Expected CLAUDE_CODE_SAFE_MODE=1\\n", () => process.exit(1));',
        "} else {",
        "  const lines = createInterface({ input: process.stdin });",
        '  lines.on("line", (line) => {',
        "    const message = JSON.parse(line);",
        '    if (message.type !== "control_request") return;',
        "    process.stdout.write(",
        "      `${JSON.stringify({",
        '        type: "control_response",',
        "        response: {",
        '          subtype: "success",',
        "          request_id: message.request_id,",
        "          response: {",
        '            claude_code_version: "2.1.358",',
        '            account: { apiProvider: "firstParty" },',
        '            models: [{ value: "sonnet", resolvedModel: "claude-sonnet-4-6", displayName: "Sonnet", description: "" }],',
        "          },",
        "        },",
        "      })}\\n`,",
        "    );",
        "  });",
        '  lines.on("close", () => process.exit(0));',
        "}",
      ].join("\n"),
    );

    const discovery = await discoverClaudeModels({
      resolveBinary: async () => fakeClaude,
      runtimeSettings: {
        env: { CLAUDE_CODE_SAFE_MODE: "0" },
        unsetEnv: ["CLAUDE_CODE_SAFE_MODE"],
      },
      env: { ...process.env, CLAUDE_CODE_SAFE_MODE: undefined },
    });
    expect(discovery).toEqual({
      claudeCodeVersion: "2.1.358",
      apiProvider: "firstParty",
      models: [
        {
          value: "sonnet",
          resolvedModel: "claude-sonnet-4-6",
          displayName: "Sonnet",
          description: "",
        },
      ],
    });
  });

  it("attaches a bounded child stderr tail to the thrown error when discovery fails", async () => {
    const tempDir = await createTempDir("paseo-fake-claude-stderr-");
    const fakeClaude = path.join(tempDir, "fake-claude.mjs");
    await fs.writeFile(
      fakeClaude,
      [
        `const noisyPrefix = "LEADING_NOISE " + "x".repeat(${MAX_CLAUDE_STDERR_CHARS});`,
        "process.stderr.write(`${noisyPrefix}\\nfatal discovery startup failure  \\n`, () => process.exit(1));",
      ].join("\n"),
    );

    let caught: unknown;
    try {
      await discoverClaudeModels({
        resolveBinary: async () => fakeClaude,
        env: process.env,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const stderr =
      typeof caught === "object" && caught !== null && "stderr" in caught
        ? caught.stderr
        : undefined;
    if (typeof stderr !== "string") {
      throw new Error("Expected discovery failure error to attach stderr");
    }
    expect(stderr.length).toBeLessThanOrEqual(MAX_CLAUDE_STDERR_CHARS);
    expect(stderr).not.toContain("LEADING_NOISE");
    expect(stderr.endsWith("fatal discovery startup failure")).toBe(true);
  });
});
