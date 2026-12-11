import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";

import type { SpawnProcessOptions } from "../../../utils/spawn.js";
import type { ACPProcessSpawner } from "./acp-agent.js";
import { CopilotACPAgentClient } from "./copilot-acp-agent.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";

// Exercise the public catalog API with a real child, including stdout EOF and
// stderr draining. No provider installation or external service is involved.
const failingCommand: [string, ...string[]] = [
  process.execPath,
  "-e",
  "process.stdin.once('data', () => { process.stderr.write('launcher failed: fixture startup error\\n'); process.exitCode = 1; process.stdin.destroy(); });",
];

class SpawnInterceptedError extends Error {
  constructor() {
    super("spawn intercepted by test adapter");
    this.name = "SpawnInterceptedError";
  }
}

class RecordingSpawner {
  readonly calls: Array<{
    command: string;
    args: string[];
    options?: SpawnProcessOptions;
  }> = [];

  get launchedArgs(): string[][] {
    return this.calls.map((call) => call.args);
  }

  readonly spawn: ACPProcessSpawner = (command, args, options) => {
    this.calls.push({ command, args, options });
    throw new SpawnInterceptedError();
  };
}

function expectPathsEqual(actual: string | undefined, expected: string): void {
  if (process.platform === "win32") {
    expect(actual?.toLowerCase()).toBe(expected.toLowerCase());
    return;
  }
  expect(actual).toBe(expected);
}

function expectDiagnosticResolvedPath(diagnostic: string, expectedPath: string): void {
  if (process.platform === "win32") {
    expect(diagnostic.toLowerCase()).toContain(`resolved path: ${expectedPath.toLowerCase()}`);
    return;
  }
  expect(diagnostic).toContain(`Resolved path: ${expectedPath}`);
}

async function writeExecutable(directory: string, name: string, body: string): Promise<string> {
  if (process.platform === "win32") {
    const executablePath = path.join(directory, `${name}.cmd`);
    await writeFile(executablePath, `@echo off\r\n${body}\r\n`);
    return executablePath;
  }
  const executablePath = path.join(directory, name);
  await writeFile(executablePath, `#!/bin/sh\n${body}\n`);
  await chmod(executablePath, 0o755);
  return executablePath;
}

async function withExecutableOnProviderPath(
  name: string,
  run: (fixture: { env: Record<string, string>; executablePath: string }) => Promise<void>,
  body = "echo 0.1",
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-acp-path-"));
  try {
    const executablePath = await writeExecutable(directory, name, body);
    const env = {
      PATH: [directory, process.env.PATH].filter(Boolean).join(path.delimiter),
    };
    await run({ env, executablePath });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

describe("ACP provider launch resolution", () => {
  test("names a missing custom ACP command without spawning a process", async () => {
    const spawner = new RecordingSpawner();
    const client = new GenericACPAgentClient({
      logger: createTestLogger(),
      providerId: "my-agent",
      command: ["paseo-missing-acp-cli", "acp"],
      spawnProcess: spawner.spawn,
    });
    await expect(client.listImportableSessions()).rejects.toThrow(
      /^my-agent command 'paseo-missing-acp-cli' not found$/,
    );
    await expect(client.createSession({ provider: "acp", cwd: process.cwd() })).rejects.toThrow(
      /^acp command 'paseo-missing-acp-cli' not found$/,
    );
    expect(spawner.calls).toEqual([]);
  });

  test("resolves a custom ACP command from the provider's PATH", async () => {
    await withExecutableOnProviderPath("paseo-fixture-acp", async ({ env, executablePath }) => {
      const spawner = new RecordingSpawner();
      const client = new GenericACPAgentClient({
        logger: createTestLogger(),
        providerId: "my-agent",
        command: ["paseo-fixture-acp", "acp"],
        env,
        spawnProcess: spawner.spawn,
      });

      await expect(client.isAvailable()).resolves.toBe(true);

      await expect(client.listImportableSessions()).rejects.toThrow(SpawnInterceptedError);
      expect(spawner.calls).toHaveLength(1);
      expectPathsEqual(spawner.calls[0]?.command, executablePath);
      expect(spawner.calls[0]?.args).toEqual(["acp"]);

      await expect(client.createSession({ provider: "acp", cwd: process.cwd() })).rejects.toThrow(
        SpawnInterceptedError,
      );
      expect(spawner.calls).toHaveLength(2);
      expectPathsEqual(spawner.calls[1]?.command, executablePath);
      expect(spawner.calls[1]?.args).toEqual(["acp"]);

      const { diagnostic } = await client.getDiagnostic();
      expectDiagnosticResolvedPath(diagnostic, executablePath);
    });
  });

  test("resolves Copilot from the provider's PATH", async () => {
    await withExecutableOnProviderPath("copilot", async ({ env, executablePath }) => {
      const spawner = new RecordingSpawner();
      const client = new CopilotACPAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { env },
        spawnProcess: spawner.spawn,
      });

      await expect(client.isAvailable()).resolves.toBe(true);

      await expect(client.listImportableSessions()).rejects.toThrow(SpawnInterceptedError);
      expect(spawner.calls).toHaveLength(1);
      expectPathsEqual(spawner.calls[0]?.command, executablePath);
      expect(spawner.calls[0]?.args).toEqual(["--acp"]);

      await expect(
        client.createSession({ provider: "copilot", cwd: process.cwd() }),
      ).rejects.toThrow(SpawnInterceptedError);
      expect(spawner.calls).toHaveLength(2);
      expectPathsEqual(spawner.calls[1]?.command, executablePath);
      expect(spawner.calls[1]?.args).toEqual(["--acp"]);

      const { diagnostic } = await client.getDiagnostic();
      expectDiagnosticResolvedPath(diagnostic, executablePath);
    });
  });

  test("runs the Copilot version check with the provider's PATH", async () => {
    await withExecutableOnProviderPath(
      "copilot",
      async ({ env, executablePath }) => {
        await writeExecutable(path.dirname(executablePath), "paseo-fixture-helper", "echo 9.8.7");
        const client = new CopilotACPAgentClient({
          logger: createTestLogger(),
          runtimeSettings: { env },
        });

        const { diagnostic } = await client.getDiagnostic();

        expect(diagnostic).toContain("Version: 9.8.7");
      },
      "paseo-fixture-helper",
    );
  });

  test("launches a Copilot command override with only its own arguments", async () => {
    const spawner = new RecordingSpawner();
    const client = new CopilotACPAgentClient({
      logger: createTestLogger(),
      runtimeSettings: {
        command: { mode: "replace", argv: [process.execPath, "--custom-acp"] },
      },
      spawnProcess: spawner.spawn,
    });

    await expect(client.listImportableSessions()).rejects.toThrow(SpawnInterceptedError);
    await expect(client.createSession({ provider: "copilot", cwd: process.cwd() })).rejects.toThrow(
      SpawnInterceptedError,
    );

    expect(spawner.launchedArgs).toEqual([["--custom-acp"], ["--custom-acp"]]);
  });

  test("keeps --acp after arguments appended to the default Copilot command", async () => {
    await withExecutableOnProviderPath("copilot", async ({ env }) => {
      const spawner = new RecordingSpawner();
      const client = new CopilotACPAgentClient({
        logger: createTestLogger(),
        runtimeSettings: { command: { mode: "append", args: ["--extra"] }, env },
        spawnProcess: spawner.spawn,
      });

      await expect(client.listImportableSessions()).rejects.toThrow(SpawnInterceptedError);
      await expect(
        client.createSession({ provider: "copilot", cwd: process.cwd() }),
      ).rejects.toThrow(SpawnInterceptedError);

      expect(spawner.launchedArgs).toEqual([
        ["--extra", "--acp"],
        ["--extra", "--acp"],
      ]);
    });
  });

  test("names a missing Copilot override command, not the default one", async () => {
    const spawner = new RecordingSpawner();
    const client = new CopilotACPAgentClient({
      logger: createTestLogger(),
      runtimeSettings: { command: { mode: "replace", argv: ["paseo-missing-copilot-cli"] } },
      spawnProcess: spawner.spawn,
    });

    await expect(client.createSession({ provider: "copilot", cwd: process.cwd() })).rejects.toThrow(
      /^copilot command 'paseo-missing-copilot-cli' not found$/,
    );
    expect(spawner.calls).toEqual([]);
  });
});

describe("ACP catalog startup failures", () => {
  test("reports a process that exits during initialize with its stderr", async () => {
    const client = new GenericACPAgentClient({
      logger: createTestLogger(),
      command: failingCommand,
    });
    await expect(
      client.fetchCatalog({ scope: "workspace", cwd: process.cwd(), force: true }),
    ).rejects.toThrow(/launcher failed: fixture startup error/);
  }, 5_000);

  test("session startup reports the same process exit with its stderr", async () => {
    const client = new GenericACPAgentClient({
      logger: createTestLogger(),
      command: failingCommand,
    });
    await expect(client.createSession({ provider: "acp", cwd: process.cwd() })).rejects.toThrow(
      /launcher failed: fixture startup error/,
    );
  }, 5_000);

  test("provider diagnostics report the startup exit instead of an initialize timeout", async () => {
    const client = new GenericACPAgentClient({
      logger: createTestLogger(),
      command: failingCommand,
      diagnosticPhaseTimeoutMs: 2_000,
    });
    const { diagnostic } = await client.getDiagnostic();
    expect(diagnostic).toContain(
      "ACP agent process exited before initialization completed (exit code 1)",
    );
    expect(diagnostic).toContain("launcher failed: fixture startup error");
    expect(diagnostic).not.toContain("initialize timed out");
  });

  test("invalid provider options reject without crashing the host process", async () => {
    const clientModule = new URL("./generic-acp-agent.ts", import.meta.url).href;
    const loggerModule = new URL("../../../test-utils/test-logger.ts", import.meta.url).href;
    const script = `
      import { GenericACPAgentClient } from ${JSON.stringify(clientModule)};
      import { createTestLogger } from ${JSON.stringify(loggerModule)};
      const client = new GenericACPAgentClient({
        logger: createTestLogger(),
        command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      });
      try {
        await client.fetchCatalog({
          scope: 'workspace', cwd: process.cwd(), force: true,
          providerOptions: { clientCapabilities: { fs: 'invalid' } },
        });
        throw new Error('Expected invalid options to reject');
      } catch (error) {
        if (error.name !== 'ZodError') throw error;
      }
      // Let child cleanup and Node's unhandled-rejection check complete.
      await new Promise(resolve => setTimeout(resolve, 100));
      console.log('host stayed alive');
    `;
    const result = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { timeout: 10_000 },
    );
    expect(result.stdout).toContain("host stayed alive");
    expect(result.stderr).toBe("");
  });

  test("a successful catalog probe still returns its models and closes cleanly", async () => {
    const client = new GenericACPAgentClient({
      logger: createTestLogger(),
      command: [
        process.execPath,
        "-e",
        `
        require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
          const request = JSON.parse(line);
          const result = request.method === 'initialize'
            ? { protocolVersion: 1, agentCapabilities: {} }
            : { sessionId: 'fixture', models: {
                currentModelId: 'fixture-model',
                availableModels: [{ modelId: 'fixture-model', name: 'Fixture model' }]
              } };
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
        });
      `,
      ],
    });
    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: process.cwd(),
      force: true,
    });
    expect(catalog.models).toEqual([
      expect.objectContaining({ id: "fixture-model", label: "Fixture model" }),
    ]);
  });
});
