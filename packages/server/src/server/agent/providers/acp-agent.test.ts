import { type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import pino from "pino";
import {
  agent as acpAgent,
  client as acpClient,
  methods,
  PROTOCOL_VERSION,
  RequestError,
  ndJsonStream,
  type AgentConnection,
  type ClientConnection,
  type CreateTerminalRequest,
  type PermissionOption,
  type PromptResponse,
  type RequestPermissionRequest,
  type SessionConfigOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

import {
  ACPAgentClient,
  ACPAgentSession,
  type SpawnedACPProcess,
  type SessionStateResponse,
  buildACPClientCapabilities,
  createLoggedNdJsonStream,
  deriveModelDefinitionsFromACP,
  deriveModesFromACP,
  mapACPUsage,
  resolveACPModeSelection,
  resolveACPModelSelection,
  summarizeACPRequestError,
} from "./acp-agent.js";
import { createIdleRuntimeCleanup } from "../idle-runtime-cleanup/index.js";
import { AgentManager } from "../agent-manager.js";
import { TestAgentStorage as AgentStorage } from "../../test-utils/agent-storage.js";
import { StaleProviderSessionError } from "../stale-provider-session-error.js";
import type { ProcessTerminator, TreeKillTarget } from "../../../utils/tree-kill.js";
import {
  COPILOT_AGENT_FEATURE_OPTION,
  COPILOT_ALLOW_ALL_MODE_ID,
  COPILOT_MODES,
  CopilotACPAgentClient,
  beforeCopilotModeWriter,
  transformCopilotConfigOptions,
  transformCopilotModeId,
  transformCopilotSessionResponse,
  transformCopilotToolSnapshot,
  writeCopilotProviderMode,
} from "./copilot-acp-agent.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";
import {
  readControllableAcpLog,
  writeControllableAcpScript,
} from "./test-utils/controllable-acp-script.js";
import { parseKiroExtensionCommands } from "./kiro-acp-agent.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import type {
  AgentCapabilityFlags,
  AgentPersistenceHandle,
  AgentSession,
  ProviderRefreshContext,
} from "../agent-sdk-types.js";
import { buildProviderRegistry } from "../provider-registry.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { buildStringCommandShellInvocation } from "../../../utils/string-command-shell.js";
import { asInternals } from "../../test-utils/class-mocks.js";
import * as spawnUtils from "../../../utils/spawn.js";

describe("buildACPClientCapabilities", () => {
  test("enables terminal execution on the host while keeping filesystem operations with the agent by default", () => {
    expect(buildACPClientCapabilities()).toEqual({
      fs: {
        readTextFile: false,
        writeTextFile: false,
      },
      terminal: true,
    });
  });

  test("applies provider capability overrides without dropping metadata", () => {
    expect(
      buildACPClientCapabilities(
        { source: "provider" },
        {
          fs: {
            readTextFile: true,
          },
          terminal: false,
        },
      ),
    ).toEqual({
      fs: {
        readTextFile: true,
        writeTextFile: false,
      },
      terminal: false,
      _meta: { source: "provider" },
    });
  });
});

interface FakeACPConnectionHandlers {
  newSession?: (params: unknown) => unknown;
  loadSession?: (params: unknown) => unknown;
  listSessions?: (params: unknown) => unknown;
  resumeSession?: (params: unknown) => unknown;
  closeSession?: (params: unknown) => unknown;
  setSessionMode?: (params: unknown) => unknown;
  setSessionModel?: (params: unknown) => unknown;
  setSessionConfigOption?: (params: unknown) => unknown;
  prompt?: (params: unknown) => unknown;
  cancel?: (params: unknown) => unknown;
}

function fakeACPConnection(
  handlers: FakeACPConnectionHandlers = {},
  signal: AbortSignal = new AbortController().signal,
) {
  return {
    signal,
    agent: {
      request: (method: string, params?: unknown) => {
        switch (method) {
          case methods.agent.session.new:
            return handlers.newSession?.(params);
          case methods.agent.session.load:
            return handlers.loadSession?.(params);
          case methods.agent.session.list:
            return handlers.listSessions?.(params);
          case methods.agent.session.resume:
            return handlers.resumeSession?.(params);
          case methods.agent.session.close:
            return handlers.closeSession?.(params);
          case methods.agent.session.setMode:
            return handlers.setSessionMode?.(params);
          case "session/set_model":
            return handlers.setSessionModel?.(params);
          case methods.agent.session.setConfigOption:
            return handlers.setSessionConfigOption?.(params);
          case methods.agent.session.prompt:
            return handlers.prompt?.(params);
          default:
            throw new Error(`Unexpected ACP request: ${method}`);
        }
      },
      notify: (method: string, params?: unknown) => {
        if (method === methods.agent.session.cancel) {
          return handlers.cancel?.(params);
        }
        throw new Error(`Unexpected ACP notification: ${method}`);
      },
    },
  };
}

interface ACPSessionInternals {
  sessionId: string | null;
  connection: ReturnType<typeof fakeACPConnection> | ClientConnection;
  activeForegroundTurnId: string | null;
  configOptions: SessionConfigOption[];
  translateSessionUpdate(update: SessionUpdate): Promise<AgentStreamEvent[]>;
  acpMcpServers(): unknown[];
}

function openPromptConnection(
  prompt: (...args: unknown[]) => Promise<unknown>,
): ReturnType<typeof fakeACPConnection> {
  return fakeACPConnection({ prompt });
}

function terminalEvents(events: AgentStreamEvent[]): AgentStreamEvent[] {
  return events.filter(
    (event) =>
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled",
  );
}

interface ACPModelSelectionInternals {
  sessionId: string | null;
  connection: ReturnType<typeof fakeACPConnection>;
  configOptions: SessionConfigOption[];
}

interface ACPConfiguredOverrideInternals {
  applySessionState(response: SessionStateResponse): void;
  sessionId: string | null;
  connection: ReturnType<typeof fakeACPConnection>;
  configOptions: SessionConfigOption[];
  availableModes: Array<{ id: string; label: string; description?: string }>;
  availableModels: Array<{ modelId: string; name: string; description?: string | null }> | null;
  currentMode: string | null;
  currentModel: string | null;
  applyConfiguredOverrides(): Promise<void>;
}

function createSession(
  options: {
    terminateProcess?: ProcessTerminator;
    launchEnv?: Record<string, string>;
  } = {},
): ACPAgentSession {
  const { terminateProcess, launchEnv } = options;
  return new ACPAgentSession(
    {
      provider: "claude-acp",
      cwd: "/tmp/paseo-acp-test",
    },
    {
      provider: "claude-acp",
      logger: createTestLogger(),
      defaultCommand: ["claude", "--acp"],
      defaultModes: [],
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      ...(terminateProcess ? { terminateProcess } : {}),
      ...(launchEnv ? { launchEnv } : {}),
    },
  );
}

// Typed substitute for the real tree-kill terminator. Records which child
// processes it was asked to terminate, so tests assert on observable state
// instead of spying on the production function. In "deferred" mode the
// terminations hang until releaseAll(), letting tests observe parallelism.
class FakeTerminator {
  readonly terminated: TreeKillTarget[] = [];
  private readonly pending: Array<() => void> = [];

  constructor(private readonly mode: "immediate" | "deferred" = "immediate") {}

  readonly terminate: ProcessTerminator = async (child) => {
    this.terminated.push(child);
    if (this.mode === "deferred") {
      await new Promise<void>((resolve) => this.pending.push(resolve));
    }
    return "terminated";
  };

  releaseAll(): void {
    for (const resolve of this.pending.splice(0)) {
      resolve();
    }
  }
}

function createSessionWithConfig(
  config: {
    provider?: string;
    modeId?: string | null;
    model?: string | null;
    providerOptions?: Record<string, unknown>;
  } = {},
  logger: ReturnType<typeof createTestLogger> = createTestLogger(),
): ACPAgentSession {
  return new ACPAgentSession(
    {
      provider: config.provider ?? "claude-acp",
      cwd: "/tmp/paseo-acp-test",
      modeId: config.modeId ?? undefined,
      model: config.model ?? undefined,
      providerOptions: config.providerOptions,
    },
    {
      provider: config.provider ?? "claude-acp",
      logger,
      defaultCommand: ["claude", "--acp"],
      defaultModes: [],
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
    },
  );
}

function createKiroSession(
  options: { waitForInitialCommands?: boolean; initialCommandsWaitTimeoutMs?: number } = {},
  logger: ReturnType<typeof createTestLogger> = createTestLogger(),
): ACPAgentSession {
  return new ACPAgentSession(
    {
      provider: "kiro",
      cwd: "/tmp/paseo-acp-test",
    },
    {
      provider: "kiro",
      logger,
      defaultCommand: ["kiro-cli", "acp"],
      defaultModes: [],
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      extensionCommandsParser: parseKiroExtensionCommands,
      waitForInitialCommands: options.waitForInitialCommands ?? false,
      initialCommandsWaitTimeoutMs: options.initialCommandsWaitTimeoutMs,
    },
  );
}

function createTerminalChildStub(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  child.stdout = new EventEmitter() as ChildProcess["stdout"];
  child.stderr = new EventEmitter() as ChildProcess["stderr"];
  child.kill = vi.fn(() => true) as ChildProcess["kill"];
  return child;
}

function createDestroyableStream(): { destroyed: boolean; destroy: () => void } {
  const stream = {
    destroyed: false,
    destroy() {
      stream.destroyed = true;
    },
  };
  return stream;
}

function createProbeChildStub(): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdin = createDestroyableStream() as unknown as ChildProcessWithoutNullStreams["stdin"];
  child.stdout = createDestroyableStream() as unknown as ChildProcessWithoutNullStreams["stdout"];
  child.stderr = createDestroyableStream() as unknown as ChildProcessWithoutNullStreams["stderr"];
  child.kill = vi.fn(() => true) as ChildProcessWithoutNullStreams["kill"];
  return child;
}

function selectConfigOption(
  category: "mode" | "model" | "thought_level",
  values: string[],
  currentValue = values[0] ?? "",
): SessionConfigOption {
  return {
    id: `${category}-option`,
    name: selectConfigOptionName(category),
    category,
    type: "select",
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  };
}

function createCopilotSessionWithConfig(
  modeId?: string | null,
  providerOptions?: Record<string, unknown>,
  defaultCommand: string[] = ["copilot", "--acp"],
): ACPAgentSession {
  return new ACPAgentSession(
    {
      provider: "copilot",
      cwd: "/tmp/paseo-acp-test",
      modeId: modeId ?? undefined,
      ...(providerOptions ? { providerOptions } : {}),
    },
    {
      provider: "copilot",
      logger: createTestLogger(),
      defaultCommand,
      defaultModes: COPILOT_MODES,
      sessionResponseTransformer: transformCopilotSessionResponse,
      configOptionsTransformer: transformCopilotConfigOptions,
      configFeatureOptions: [COPILOT_AGENT_FEATURE_OPTION],
      modeIdTransformer: transformCopilotModeId,
      providerModeWriter: writeCopilotProviderMode,
      beforeModeWriter: beforeCopilotModeWriter,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
    },
  );
}

function copilotModeConfigOption(currentValue: string): SessionConfigOption {
  return {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue,
    options: [
      {
        value: "https://agentclientprotocol.com/protocol/session-modes#agent",
        name: "Agent",
      },
      {
        value: "https://agentclientprotocol.com/protocol/session-modes#plan",
        name: "Plan",
      },
      {
        value: "https://agentclientprotocol.com/protocol/session-modes#autopilot",
        name: "Autopilot",
      },
    ],
  };
}

function copilotAllowAllConfigOption(currentValue: "on" | "off"): SessionConfigOption {
  return {
    id: "allow_all",
    name: "Allow All",
    category: "permissions",
    type: "select",
    currentValue,
    options: [
      { value: "on", name: "On" },
      { value: "off", name: "Off" },
    ],
  };
}

function copilotAgentConfigOption(currentValue: string): SessionConfigOption {
  return {
    id: "agent",
    name: "Agent",
    category: "_agent",
    type: "select",
    currentValue,
    options: [
      {
        value: "",
        name: "",
      },
      {
        value: "Probe Agent",
        name: "Probe Agent",
        description: "Temporary probe agent",
      },
    ],
  };
}

function selectConfigOptionName(category: "mode" | "model" | "thought_level"): string {
  if (category === "mode") {
    return "Mode";
  }
  if (category === "model") {
    return "Model";
  }
  return "Thinking";
}

function prepareConfiguredOverrideSession(
  session: ACPAgentSession,
  options: {
    currentMode?: string | null;
    availableModes?: Array<{ id: string; label: string; description?: string }>;
    currentModel?: string | null;
    availableModels?: Array<{ modelId: string; name: string; description?: string | null }> | null;
    configOptions?: SessionConfigOption[];
    connection?: Partial<{
      setSessionMode: (input: { sessionId: string; modeId: string }) => Promise<void>;
      setSessionConfigOption: (input: {
        sessionId: string;
        configId: string;
        value: string;
      }) => Promise<unknown>;
      unstable_setSessionModel:
        | ((input: { sessionId: string; modelId: string }) => Promise<void>)
        | undefined;
    }>;
  } = {},
): {
  internals: ACPConfiguredOverrideInternals;
  setSessionMode: ReturnType<typeof vi.fn>;
  unstableSetSessionModel: ReturnType<typeof vi.fn>;
  setSessionConfigOption: ReturnType<typeof vi.fn>;
} {
  const setSessionMode = vi.fn(async () => undefined);
  const unstableSetSessionModel = vi.fn(async () => undefined);
  const setSessionConfigOption = vi.fn(async () => ({
    configOptions: options.configOptions ?? [],
  }));
  const internals = asInternals<ACPConfiguredOverrideInternals>(session);
  const availableModes = options.availableModes ?? [];
  const modes =
    availableModes.length > 0
      ? {
          currentModeId: options.currentMode ?? availableModes[0]!.id,
          availableModes: availableModes.map((mode) => ({
            id: mode.id,
            label: mode.label,
            description: mode.description,
            name: mode.label,
          })),
        }
      : undefined;
  internals.applySessionState({
    sessionId: "session-1",
    modes,
    configOptions: options.configOptions ?? [],
  });
  internals.sessionId = "session-1";
  const connectionOverrides = options.connection ?? {};
  internals.connection = fakeACPConnection({
    setSessionMode: (connectionOverrides.setSessionMode ?? setSessionMode) as (
      params: unknown,
    ) => unknown,
    setSessionConfigOption: (connectionOverrides.setSessionConfigOption ??
      setSessionConfigOption) as (params: unknown) => unknown,
    setSessionModel: ("unstable_setSessionModel" in connectionOverrides
      ? connectionOverrides.unstable_setSessionModel
      : unstableSetSessionModel) as ((params: unknown) => unknown) | undefined,
  });
  internals.availableModes = options.availableModes ?? [];
  internals.availableModels = options.availableModels ?? null;
  internals.configOptions = options.configOptions ?? [];
  internals.currentMode = options.currentMode ?? null;
  internals.currentModel = options.currentModel ?? null;

  return { internals, setSessionMode, unstableSetSessionModel, setSessionConfigOption };
}

test("ACP setModel only uses config-option fallback when the matching select choice contains the model", async () => {
  const logger = createTestLogger();
  const childLogger = { trace: vi.fn(), warn: vi.fn() };
  vi.spyOn(logger, "child").mockReturnValue(asInternals<typeof logger>(childLogger));
  const session = createSessionWithConfig({}, logger);
  const setSessionConfigOption = vi.fn(async () => ({
    configOptions: [
      {
        id: "model-option",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "sonnet",
        options: [{ value: "sonnet", name: "Sonnet" }],
      },
    ],
  }));
  const internals = asInternals<ACPModelSelectionInternals>(session);
  internals.sessionId = "session-1";
  internals.connection = fakeACPConnection({ setSessionConfigOption });
  internals.configOptions = [
    {
      id: "model-option",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "sonnet",
      options: [{ value: "sonnet", name: "Sonnet" }],
    },
  ];

  await session.setModel("sonnet");

  expect(setSessionConfigOption).toHaveBeenCalledWith({
    sessionId: "session-1",
    configId: "model-option",
    value: "sonnet",
  });

  setSessionConfigOption.mockClear();

  await expect(session.setModel("new-provider-model")).resolves.toEqual({ model: "sonnet" });
  expect(childLogger.warn).toHaveBeenCalledWith(
    { value: "new-provider-model" },
    expect.stringContaining("is not a valid claude-acp model config option"),
  );
  expect(setSessionConfigOption).not.toHaveBeenCalled();
});

describe("createLoggedNdJsonStream", () => {
  test("routes malformed ACP stdout through the provider logger instead of console.error", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const logger = {
      warn: vi.fn(),
    };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const stream = createLoggedNdJsonStream(output.writable, input.readable, {
      logger: asInternals<ReturnType<typeof createTestLogger>>(logger),
      provider: "gemini",
    });
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    await writer.write(
      new TextEncoder().encode(
        'Please visit the following URL to authorize the application:\n{"jsonrpc":"2.0","method":"ok","params":{}}\n',
      ),
    );

    const parsed = await reader.read();

    expect(parsed.value).toEqual({ jsonrpc: "2.0", method: "ok", params: {} });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        err: {
          type: "SyntaxError",
          message: "ACP stdout line was not valid JSON",
        },
        provider: "gemini",
      }),
      "ACP agent emitted non-JSON stdout; ignoring line",
    );
    expect(logger.warn.mock.calls[0]?.[0]).not.toHaveProperty("linePreview");
    expect(consoleError).not.toHaveBeenCalled();

    await writer.close();
    reader.releaseLock();
    consoleError.mockRestore();
  });

  test("normalizes stringified numeric ACP response ids", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const logger = {
      warn: vi.fn(),
    };

    const stream = createLoggedNdJsonStream(output.writable, input.readable, {
      logger: asInternals<ReturnType<typeof createTestLogger>>(logger),
      provider: "deepseek-tui",
    });
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    await writer.write(
      new TextEncoder().encode('{"jsonrpc":"2.0","id":"0","result":{"ok":true}}\n'),
    );

    const parsed = await reader.read();

    expect(parsed.value).toEqual({ jsonrpc: "2.0", id: 0, result: { ok: true } });
    expect(logger.warn).not.toHaveBeenCalled();

    await writer.close();
    reader.releaseLock();
  });

  test("does not log terminal control sequences from malformed ACP stdout", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const logger = {
      warn: vi.fn(),
    };

    const stream = createLoggedNdJsonStream(output.writable, input.readable, {
      logger: asInternals<ReturnType<typeof createTestLogger>>(logger),
      provider: "gemini",
    });
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    await writer.write(new TextEncoder().encode('\u001b[1G\u001b[0JEn\n{"ok":true}\n'));

    const parsed = await reader.read();

    expect(parsed.value).toEqual({ ok: true });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("\u001b");
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("[1G");
    expect(logger.warn.mock.calls[0]?.[0]).toEqual({
      err: {
        type: "SyntaxError",
        message: "ACP stdout line was not valid JSON",
      },
      provider: "gemini",
    });

    await writer.close();
    reader.releaseLock();
  });

  test("ignores non-object JSON stdout lines instead of ending the chat", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const logger = {
      warn: vi.fn(),
    };

    const stream = createLoggedNdJsonStream(output.writable, input.readable, {
      logger: asInternals<ReturnType<typeof createTestLogger>>(logger),
      provider: "antigravity",
    });
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    await writer.write(
      new TextEncoder().encode(
        'null\n42\n"debug"\n{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n',
      ),
    );

    const parsed = await reader.read();

    expect(parsed.value).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    expect(logger.warn).toHaveBeenCalledTimes(3);

    await writer.close();
    reader.releaseLock();
  });

  test("rejects an oversized non-response line at 64 MiB without parsing it", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const logger = {
      warn: vi.fn(),
    };

    const stream = createLoggedNdJsonStream(output.writable, input.readable, {
      logger: asInternals<ReturnType<typeof createTestLogger>>(logger),
      provider: "antigravity",
    });
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    const chunk = Buffer.alloc(64 * 1024, "x");
    const writeOversized = (async () => {
      await writer.write(Buffer.from('{"jsonrpc":"2.0","method":"session/update","params":"'));
      for (let index = 0; index < 1025; index += 1) {
        await writer.write(chunk);
      }
    })();

    await expect(reader.read()).rejects.toThrow(
      /Start a new thread or reduce the provider response size/,
    );
    await writeOversized.catch(() => undefined);
    reader.releaseLock();
  });

  test("turns an oversized JSON-RPC response into a per-request error and keeps the stream open", async () => {
    const input = new TransformStream<Uint8Array, Uint8Array>();
    const output = new TransformStream<Uint8Array, Uint8Array>();
    const logger = {
      warn: vi.fn(),
    };

    const stream = createLoggedNdJsonStream(output.writable, input.readable, {
      logger: asInternals<ReturnType<typeof createTestLogger>>(logger),
      provider: "antigravity",
    });
    const reader = stream.readable.getReader();
    const writer = input.writable.getWriter();

    const chunk = Buffer.alloc(64 * 1024, "x");
    const writeStream = (async () => {
      await writer.write(Buffer.from('{"jsonrpc":"2.0","id":7,"result":"'));
      for (let index = 0; index < 1025; index += 1) {
        await writer.write(chunk);
      }
      await writer.write(Buffer.from('"}\n{"jsonrpc":"2.0","id":8,"result":{"ok":true}}\n'));
      await writer.close();
    })();

    const first = await reader.read();
    expect(first.value).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: {
        code: -32603,
        message: expect.stringMatching(/Start a new thread or reduce the provider response size/),
      },
    });
    const second = await reader.read();
    expect(second.value).toEqual({ jsonrpc: "2.0", id: 8, result: { ok: true } });

    await writeStream;
    reader.releaseLock();
  });
});

describe("ACPAgentSession terminal tools", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("runs single-string terminal commands through the platform shell", async () => {
    const child = createTerminalChildStub();
    const spawn = vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    const session = createSession();
    const shell = buildStringCommandShellInvocation({
      command: "git -C /repo status --short",
      windowsShell: "cmd",
    });

    await session.createTerminal({
      sessionId: "session-1",
      command: "git -C /repo status --short",
      cwd: "/repo",
    });

    expect(spawn).toHaveBeenCalledWith(
      shell.shell,
      shell.args,
      expect.objectContaining({
        cwd: "/repo",
        envOverlay: expect.objectContaining({ BASH_ENV: undefined }),
        shell: false,
      }),
    );
  });

  test("preserves cmd semantics for single-string terminal commands on Windows", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    try {
      const child = createTerminalChildStub();
      const spawn = vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
      const session = createSession();

      await session.createTerminal({
        sessionId: "session-1",
        command: "echo %TEMP% && echo ok",
        cwd: "C:\\repo",
      });

      expect(spawn).toHaveBeenCalledWith(
        "cmd.exe",
        ["/c", "echo %TEMP% && echo ok"],
        expect.objectContaining({
          cwd: "C:\\repo",
          envOverlay: expect.objectContaining({ BASH_ENV: undefined }),
          shell: false,
        }),
      );
    } finally {
      Object.defineProperty(process, "platform", {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  test("preserves explicit terminal argv", async () => {
    const child = createTerminalChildStub();
    const spawn = vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    const session = createSession();

    await session.createTerminal({
      sessionId: "session-1",
      command: "git",
      args: ["status", "--short"],
      cwd: "/repo",
    });

    expect(spawn).toHaveBeenCalledWith(
      "git",
      ["status", "--short"],
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  // Terminals the daemon opens for an agent are siblings of the agent process, so
  // they inherit nothing from it. They carry the agent's identity only if the
  // session puts its launch environment on them, the way its transport spawn does.
  describe("agent launch environment", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const readLaunchIdentityArgs = [
      "-e",
      "process.stdout.write(JSON.stringify({ id: process.env.PASEO_AGENT_ID ?? null, cwd: process.env.PASEO_AGENT_CWD ?? null, extra: process.env.PASEO_TEST_EXTRA ?? null }))",
    ];

    async function readLaunchIdentity(
      session: ACPAgentSession,
      params: Partial<CreateTerminalRequest> = {},
    ): Promise<{ id: string | null; cwd: string | null; extra: string | null }> {
      const terminal = await session.createTerminal({
        sessionId: "session-1",
        command: process.execPath,
        args: readLaunchIdentityArgs,
        cwd: process.cwd(),
        ...params,
      });
      await session.waitForTerminalExit({
        sessionId: "session-1",
        terminalId: terminal.terminalId,
      });
      const { output } = await session.terminalOutput({
        sessionId: "session-1",
        terminalId: terminal.terminalId,
      });
      return JSON.parse(output.trim());
    }

    test("gives the terminal the agent's identity", async () => {
      // The daemon itself does not run inside a Paseo agent.
      vi.stubEnv("PASEO_AGENT_ID", undefined);
      vi.stubEnv("PASEO_AGENT_CWD", undefined);
      const session = createSession({
        launchEnv: {
          PASEO_AGENT_ID: "agent-1",
          PASEO_AGENT_CWD: "/repo",
        },
      });

      await expect(readLaunchIdentity(session)).resolves.toMatchObject({
        id: "agent-1",
        cwd: "/repo",
      });
    });

    test("prefers the agent's identity over the daemon's own environment", async () => {
      // A daemon started from inside another Paseo agent carries that agent's id.
      vi.stubEnv("PASEO_AGENT_ID", "daemon-host-agent");
      vi.stubEnv("PASEO_AGENT_CWD", "/elsewhere");
      const session = createSession({
        launchEnv: {
          PASEO_AGENT_ID: "agent-1",
          PASEO_AGENT_CWD: "/repo",
        },
      });

      await expect(readLaunchIdentity(session)).resolves.toMatchObject({
        id: "agent-1",
        cwd: "/repo",
      });
    });

    test("lets the requested terminal environment win over the launch environment", async () => {
      const session = createSession({
        launchEnv: {
          PASEO_AGENT_ID: "agent-1",
          PASEO_TEST_EXTRA: "from-launch",
        },
      });

      await expect(
        readLaunchIdentity(session, {
          env: [{ name: "PASEO_TEST_EXTRA", value: "from-request" }],
        }),
      ).resolves.toMatchObject({ id: "agent-1", extra: "from-request" });
    });

    test("carries the agent's identity into single-string shell commands", async () => {
      const child = createTerminalChildStub();
      const spawn = vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
      const session = createSession({ launchEnv: { PASEO_AGENT_ID: "agent-1" } });

      await session.createTerminal({
        sessionId: "session-1",
        command: "paseo heartbeat create --every 5m",
        cwd: "/repo",
      });

      expect(spawn).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({
          envOverlay: expect.objectContaining({
            PASEO_AGENT_ID: "agent-1",
            BASH_ENV: undefined,
          }),
        }),
      );
    });
  });

  test("surfaces spawn errors through terminal output and waitForTerminalExit", async () => {
    const child = createTerminalChildStub();
    vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child);
    const session = createSession();

    const terminal = await session.createTerminal({
      sessionId: "session-1",
      command: "missing-command",
    });
    child.emit("error", new Error("spawn missing-command ENOENT"));

    await expect(
      session.waitForTerminalExit({
        sessionId: "session-1",
        terminalId: terminal.terminalId,
      }),
    ).rejects.toThrow("spawn missing-command ENOENT");
    await expect(
      session.terminalOutput({
        sessionId: "session-1",
        terminalId: terminal.terminalId,
      }),
    ).resolves.toMatchObject({
      output: "spawn missing-command ENOENT\n",
      truncated: false,
    });
  });

  test("trims large terminal output without rescanning the retained suffix", async () => {
    const session = createSession();
    const terminal = await session.createTerminal({
      sessionId: "session-1",
      command: process.execPath,
      args: ["-e", 'process.stdout.write("x".repeat(1024 * 1024))'],
      cwd: process.cwd(),
      outputByteLimit: 1024,
    });
    await session.waitForTerminalExit({ sessionId: "session-1", terminalId: terminal.terminalId });

    await expect(
      session.terminalOutput({ sessionId: "session-1", terminalId: terminal.terminalId }),
    ).resolves.toEqual({
      output: "x".repeat(1024),
      truncated: true,
      exitStatus: { exitCode: 0, signal: null },
    });
  }, 1000);

  test("trims terminal output at a UTF-8 character boundary", async () => {
    const session = createSession();
    const terminal = await session.createTerminal({
      sessionId: "session-1",
      command: process.execPath,
      args: ["-e", 'process.stdout.write("😀ab")'],
      cwd: process.cwd(),
      outputByteLimit: 3,
    });
    await session.waitForTerminalExit({ sessionId: "session-1", terminalId: terminal.terminalId });

    await expect(
      session.terminalOutput({ sessionId: "session-1", terminalId: terminal.terminalId }),
    ).resolves.toEqual({
      output: "ab",
      truncated: true,
      exitStatus: { exitCode: 0, signal: null },
    });
  });
});

describe("mapACPUsage", () => {
  test("maps ACP usage fields into Paseo usage", () => {
    expect(
      mapACPUsage({
        inputTokens: 11,
        outputTokens: 7,
        totalTokens: 18,
        cachedReadTokens: 5,
      }),
    ).toEqual({
      inputTokens: 11,
      outputTokens: 7,
      cachedInputTokens: 5,
    });
  });
});

describe("ACP context-window usage", () => {
  async function emitUsageUpdate(update: {
    used: number;
    size: number;
  }): Promise<{ events: unknown[] }> {
    const session = createSessionWithConfig({ provider: "dsh" });
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    const events: unknown[] = [];
    session.subscribe((event) => {
      if (event.type === "usage_updated") events.push(event);
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: { sessionUpdate: "usage_update", used: update.used, size: update.size },
    });
    return { events };
  }

  test("forwards usage_update as context-window usage state", async () => {
    const { events } = await emitUsageUpdate({ used: 13_759, size: 1_000_000 });

    expect(events).toEqual([
      {
        type: "usage_updated",
        provider: "dsh",
        usage: { contextWindowMaxTokens: 1_000_000, contextWindowUsedTokens: 13_759 },
      },
    ]);
  });

  test("emits nothing when size and used cannot both drive a meter", async () => {
    await expect(
      emitUsageUpdate({ used: -1, size: 0 }).then((result) => result.events),
    ).resolves.toEqual([]);
    await expect(
      emitUsageUpdate({ used: 13_759, size: 0 }).then((result) => result.events),
    ).resolves.toEqual([]);
  });
});

describe("deriveModesFromACP", () => {
  test("prefers explicit ACP mode state", () => {
    const result = deriveModesFromACP(
      [{ id: "fallback", label: "Fallback" }],
      {
        availableModes: [
          { id: "default", name: "Always Ask", description: "Prompt before tools" },
          { id: "plan", name: "Plan", description: "Read only" },
        ],
        currentModeId: "plan",
      },
      [],
    );

    expect(result).toEqual({
      modes: [
        { id: "default", label: "Always Ask", description: "Prompt before tools" },
        { id: "plan", label: "Plan", description: "Read only" },
      ],
      currentModeId: "plan",
    });
  });

  test("falls back to config options when explicit mode state is absent", () => {
    const result = deriveModesFromACP([{ id: "fallback", label: "Fallback" }], null, [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "acceptEdits",
        options: [
          { value: "default", name: "Always Ask" },
          { value: "acceptEdits", name: "Accept File Edits" },
        ],
      },
    ]);

    expect(result).toEqual({
      modes: [
        { id: "default", label: "Always Ask", description: undefined },
        { id: "acceptEdits", label: "Accept File Edits", description: undefined },
      ],
      currentModeId: "acceptEdits",
    });
  });

  test("returns an empty mode list when fallback modes are empty and config only exposes thought levels", () => {
    const result = deriveModesFromACP([], null, [
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ]);

    expect(result).toEqual({
      modes: [],
      currentModeId: null,
    });
  });
});

describe("ACP selection validity helpers", () => {
  test("classifies advertised ACP modes and select config option choices", () => {
    const result = resolveACPModeSelection({
      modeId: "plan",
      availableModes: [
        { id: "default", label: "Always Ask" },
        { id: "plan", label: "Plan" },
      ],
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Always Ask" }],
        },
      ],
    });

    expect(result).toMatchObject({
      availableMode: { id: "plan", label: "Plan" },
      configChoice: null,
      hasAvailableModes: true,
    });
    expect(result.configOption?.id).toBe("mode");
  });

  test("classifies model select config option choices separately from advertised models", () => {
    const result = resolveACPModelSelection({
      modelId: "opus",
      availableModels: [{ modelId: "sonnet", name: "Sonnet", description: null }],
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "sonnet",
          options: [
            {
              group: "Anthropic",
              options: [{ value: "opus", name: "Opus", description: "Deep" }],
            },
          ],
        },
      ],
    });

    expect(result).toMatchObject({
      availableModel: null,
      configChoice: {
        value: "opus",
        name: "Opus",
        description: "Deep",
        group: "Anthropic",
      },
      hasAvailableModels: true,
    });
    expect(result.configOption?.id).toBe("model");
  });
});

describe("ACP search tool details", () => {
  async function completedSearchDetail(
    start: Record<string, unknown>,
    end: Record<string, unknown>,
  ): Promise<unknown> {
    const internals = asInternals<ACPSessionInternals>(createSession());
    await internals.translateSessionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "ws-1",
      kind: "search",
      status: "in_progress",
      title: "Web search:",
      ...start,
    } as SessionUpdate);
    const events = await internals.translateSessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "ws-1",
      status: "completed",
      ...end,
    } as SessionUpdate);
    const last = events.at(-1);
    if (last?.type !== "timeline" || last.item.type !== "tool_call") {
      throw new Error("Expected a tool call timeline item");
    }
    return last.item.detail;
  }

  test("reads a Grok web search query and its sources", async () => {
    const detail = await completedSearchDetail(
      { rawInput: { variant: "WebSearch", backend: true } },
      {
        title: "Web search:",
        rawOutput: {
          action: {
            type: "search",
            query: "react native onLayout nativeEvent",
            sources: [
              { type: "url", url: "https://reactnative.dev/docs/layoutevent" },
              { type: "url", url: "https://stackoverflow.com/questions/56738500" },
              { type: "url", url: "https://reactnative.dev/docs/layoutevent" },
            ],
          },
          id: "ws-1",
          status: "completed",
        },
      },
    );
    expect(detail).toEqual({
      type: "search",
      query: "react native onLayout nativeEvent",
      toolName: "web_search",
      webResults: [
        {
          title: "https://reactnative.dev/docs/layoutevent",
          url: "https://reactnative.dev/docs/layoutevent",
        },
        {
          title: "https://stackoverflow.com/questions/56738500",
          url: "https://stackoverflow.com/questions/56738500",
        },
      ],
    });
  });

  test("shows the page a Grok open_page action opened", async () => {
    const detail = await completedSearchDetail(
      { rawInput: { variant: "WebSearch", backend: true } },
      {
        rawOutput: {
          action: { type: "open_page", url: "https://reactnative.dev/docs/view" },
          id: "ws-1",
          status: "completed",
        },
      },
    );
    expect(detail).toEqual({
      type: "search",
      query: "https://reactnative.dev/docs/view",
      toolName: "web_search",
      webResults: [
        { title: "https://reactnative.dev/docs/view", url: "https://reactnative.dev/docs/view" },
      ],
    });
  });

  test("lists web resource_link content blocks as results", async () => {
    const detail = await completedSearchDetail(
      { title: "Search the web", rawInput: { query: "acp spec" } },
      {
        content: [
          {
            type: "content",
            content: {
              type: "resource_link",
              uri: "https://agentclientprotocol.com/",
              name: "ACP",
            },
          },
          {
            type: "content",
            content: {
              type: "resource_link",
              uri: "https://github.com/agentclientprotocol",
              name: "repo",
              title: "ACP on GitHub",
            },
          },
        ],
      },
    );
    expect(detail).toEqual({
      type: "search",
      query: "acp spec",
      toolName: "web_search",
      content: "https://agentclientprotocol.com/\nACP on GitHub",
      webResults: [
        { title: "ACP", url: "https://agentclientprotocol.com/" },
        { title: "ACP on GitHub", url: "https://github.com/agentclientprotocol" },
      ],
    });
  });

  test("keeps a file search as a plain search", async () => {
    const detail = await completedSearchDetail(
      { title: "Find a.ts", rawInput: { pattern: "*.ts" } },
      {
        content: [
          {
            type: "content",
            content: { type: "resource_link", uri: "file:///repo/a.ts", name: "a.ts" },
          },
          { type: "content", content: { type: "text", text: "a.ts:1" } },
        ],
        locations: [{ path: "/repo/a.ts" }],
      },
    );
    expect(detail).toEqual({
      type: "search",
      query: "*.ts",
      toolName: "search",
      content: "file:///repo/a.ts\na.ts:1",
      filePaths: ["/repo/a.ts"],
    });
  });
});

describe("ACPAgentSession Zed parity", () => {
  test("applies valid stored mode/model values, routes current_mode_update, and skips invalid Cursor-style stored values with warnings", async () => {
    const validSession = createSessionWithConfig({ modeId: "plan", model: "sonnet" });
    const valid = prepareConfiguredOverrideSession(validSession, {
      currentMode: "default",
      availableModes: [
        { id: "default", label: "Always Ask" },
        { id: "plan", label: "Plan" },
      ],
      currentModel: "haiku",
      availableModels: [
        { modelId: "haiku", name: "Haiku", description: null },
        { modelId: "sonnet", name: "Sonnet", description: null },
      ],
    });

    await valid.internals.applyConfiguredOverrides();
    expect(valid.setSessionMode).toHaveBeenCalledWith({ sessionId: "session-1", modeId: "plan" });
    expect(valid.unstableSetSessionModel).toHaveBeenCalledWith({
      sessionId: "session-1",
      modelId: "sonnet",
    });

    const modeEvents = await asInternals<ACPSessionInternals>(validSession).translateSessionUpdate({
      sessionUpdate: "current_mode_update",
      currentModeId: "default",
    });
    expect(modeEvents).toEqual([
      {
        type: "mode_changed",
        provider: "claude-acp",
        currentModeId: "default",
        availableModes: [
          { id: "default", label: "Always Ask" },
          { id: "plan", label: "Plan" },
        ],
      },
    ]);
    expect(await validSession.getCurrentMode()).toBe("default");

    const logger = createTestLogger();
    const childLogger = { trace: vi.fn(), warn: vi.fn() };
    vi.spyOn(logger, "child").mockReturnValue(asInternals<typeof logger>(childLogger));
    const invalidSession = createSessionWithConfig(
      { modeId: "acceptEdits", model: "opus" },
      logger,
    );
    const invalid = prepareConfiguredOverrideSession(invalidSession, {
      currentMode: "default",
      availableModes: [
        { id: "default", label: "Always Ask" },
        { id: "plan", label: "Plan" },
      ],
      currentModel: "sonnet",
      availableModels: [{ modelId: "sonnet", name: "Sonnet", description: null }],
    });

    await expect(invalid.internals.applyConfiguredOverrides()).resolves.toBeUndefined();
    expect(invalid.setSessionMode).not.toHaveBeenCalled();
    expect(invalid.unstableSetSessionModel).not.toHaveBeenCalled();
    expect(childLogger.warn).toHaveBeenCalledWith(
      { value: expect.stringContaining("acceptEdits") },
      expect.stringContaining("not valid"),
    );
    expect(childLogger.warn).toHaveBeenCalledWith(
      { value: expect.stringContaining("opus") },
      expect.stringContaining("not a valid"),
    );
  });

  test("does not use config-option fallback when Cursor-style availableModes omit the stored mode", async () => {
    const session = createSessionWithConfig({ modeId: "acceptEdits" });
    const { internals, setSessionConfigOption } = prepareConfiguredOverrideSession(session, {
      currentMode: "default",
      availableModes: [
        { id: "default", label: "Always Ask" },
        { id: "plan", label: "Plan" },
      ],
      configOptions: [selectConfigOption("mode", ["default", "acceptEdits"], "default")],
      connection: { unstable_setSessionModel: undefined },
    });

    await expect(internals.applyConfiguredOverrides()).resolves.toBeUndefined();
    expect(setSessionConfigOption).not.toHaveBeenCalled();
  });

  test("does not fail session start when configured model cannot be applied by ACP", async () => {
    const logger = createTestLogger();
    const childLogger = { trace: vi.fn(), warn: vi.fn() };
    vi.spyOn(logger, "child").mockReturnValue(asInternals<typeof logger>(childLogger));
    const session = createSessionWithConfig(
      { provider: "deepseek-tui", model: "deepseek/v4" },
      logger,
    );
    const { internals, setSessionConfigOption, unstableSetSessionModel } =
      prepareConfiguredOverrideSession(session, {
        currentModel: null,
        availableModels: null,
        configOptions: [],
        connection: { unstable_setSessionModel: undefined },
      });

    await expect(internals.applyConfiguredOverrides()).resolves.toBeUndefined();
    expect(unstableSetSessionModel).not.toHaveBeenCalled();
    expect(setSessionConfigOption).not.toHaveBeenCalled();
    expect(childLogger.warn).toHaveBeenCalledWith(
      { value: "deepseek/v4" },
      "deepseek-tui does not expose ACP model selection; using provider default model",
    );
  });

  test("routes config_option_update and refreshes derived mode, model, and thinking state", async () => {
    const session = createSession();
    const internals = asInternals<ACPSessionInternals>(session);

    const events = await internals.translateSessionUpdate({
      sessionUpdate: "config_option_update",
      configOptions: [
        selectConfigOption("mode", ["default", "plan"], "plan"),
        selectConfigOption("model", ["sonnet", "opus"], "opus"),
        selectConfigOption("thought_level", ["low", "high"], "high"),
      ],
    });

    expect(events).toMatchObject([
      {
        type: "mode_changed",
        provider: "claude-acp",
        currentModeId: "plan",
        availableModes: [
          { id: "default", label: "default" },
          { id: "plan", label: "plan" },
        ],
      },
      {
        type: "model_changed",
        provider: "claude-acp",
        runtimeInfo: expect.objectContaining({
          model: "opus",
          thinkingOptionId: "high",
          modeId: "plan",
        }),
      },
      {
        type: "thinking_option_changed",
        provider: "claude-acp",
        thinkingOptionId: "high",
      },
    ]);
    expect(internals.configOptions).toEqual([
      selectConfigOption("mode", ["default", "plan"], "plan"),
      selectConfigOption("model", ["sonnet", "opus"], "opus"),
      selectConfigOption("thought_level", ["low", "high"], "high"),
    ]);
    expect(await session.getAvailableModes()).toEqual([
      { id: "default", label: "default" },
      { id: "plan", label: "plan" },
    ]);
    expect(await session.getCurrentMode()).toBe("plan");
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      model: "opus",
      thinkingOptionId: "high",
      modeId: "plan",
    });
  });

  test("keeps pushed mode when a later config_option_update has no mode payload", async () => {
    const session = createSession();
    const internals = asInternals<ACPSessionInternals>(session);

    await internals.translateSessionUpdate({
      sessionUpdate: "current_mode_update",
      currentModeId: "plan",
    });
    const events = await internals.translateSessionUpdate({
      sessionUpdate: "config_option_update",
      configOptions: [selectConfigOption("model", ["sonnet"], "sonnet")],
    });

    expect(events.map((event) => event.type)).toEqual(["model_changed"]);
    expect(await session.getCurrentMode()).toBe("plan");
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      model: "sonnet",
      modeId: "plan",
    });
  });

  test("uses last writer when current_mode_update and config_option_update both include a mode", async () => {
    const session = createSession();
    const internals = asInternals<ACPSessionInternals>(session);

    const configEvents = await internals.translateSessionUpdate({
      sessionUpdate: "config_option_update",
      configOptions: [selectConfigOption("mode", ["default", "plan"], "plan")],
    });
    const modeEvents = await internals.translateSessionUpdate({
      sessionUpdate: "current_mode_update",
      currentModeId: "default",
    });

    expect(configEvents).toMatchObject([{ type: "mode_changed", currentModeId: "plan" }]);
    expect(modeEvents).toMatchObject([{ type: "mode_changed", currentModeId: "default" }]);
    expect(await session.getCurrentMode()).toBe("default");
  });

  test("uses canonical mode returned by setSessionConfigOption response", async () => {
    const session = createSession();
    const internals = asInternals<ACPModelSelectionInternals>(session);
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    internals.sessionId = "session-1";
    internals.configOptions = [selectConfigOption("mode", ["ask", "default"], "ask")];
    internals.connection = fakeACPConnection({
      setSessionConfigOption: vi.fn(async () => ({
        configOptions: [selectConfigOption("mode", ["ask", "default"], "default")],
      })),
    });

    await session.setMode("ask");
    unsubscribe();

    expect(await session.getCurrentMode()).toBe("default");
    expect(events).toMatchObject([
      {
        type: "mode_changed",
        provider: "claude-acp",
        currentModeId: "default",
        availableModes: [
          { id: "ask", label: "ask" },
          { id: "default", label: "default" },
        ],
      },
    ]);
  });

  test("uses canonical model returned by setSessionConfigOption response", async () => {
    const session = createSession();
    const internals = asInternals<ACPModelSelectionInternals>(session);
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    internals.sessionId = "session-1";
    internals.configOptions = [selectConfigOption("model", ["claude-sonnet", "sonnet"], "sonnet")];
    internals.connection = fakeACPConnection({
      setSessionConfigOption: vi.fn(async () => ({
        configOptions: [selectConfigOption("model", ["claude-sonnet", "sonnet"], "sonnet")],
      })),
    });

    await session.setModel("claude-sonnet");
    unsubscribe();

    await expect(session.getRuntimeInfo()).resolves.toMatchObject({ model: "sonnet" });
    expect(events).toContainEqual({
      type: "model_changed",
      provider: "claude-acp",
      runtimeInfo: expect.objectContaining({ model: "sonnet" }),
    });
  });

  test("uses canonical thinking option returned by setSessionConfigOption response", async () => {
    const session = createSession();
    const internals = asInternals<ACPModelSelectionInternals>(session);
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    internals.sessionId = "session-1";
    internals.configOptions = [
      selectConfigOption("thought_level", ["think-hard", "high"], "think-hard"),
    ];
    internals.connection = fakeACPConnection({
      setSessionConfigOption: vi.fn(async () => ({
        configOptions: [selectConfigOption("thought_level", ["think-hard", "high"], "high")],
      })),
    });

    await session.setThinkingOption("think-hard");
    unsubscribe();

    await expect(session.getRuntimeInfo()).resolves.toMatchObject({ thinkingOptionId: "high" });
    expect(events).toContainEqual({
      type: "thinking_option_changed",
      provider: "claude-acp",
      thinkingOptionId: "high",
    });
  });

  test("passes generic ACP permission requests through to the user", async () => {
    const session = createSessionWithConfig({
      provider: "cursor-acp",
      modeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    });
    const events: AgentStreamEvent[] = [];
    const permissionOptions: PermissionOption[] = [
      { optionId: "allow-once", name: "Allow", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ];

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    session.subscribe((event) => {
      events.push(event);
    });

    const permission = session.requestPermission({
      sessionId: "session-1",
      toolCall: {
        toolCallId: "tool-1",
        title: "Edit file",
        kind: "edit",
        status: "pending",
      },
      options: permissionOptions,
    } satisfies RequestPermissionRequest);

    await Promise.resolve();

    const requested = events.find((event) => event.type === "permission_requested");
    expect(requested).toMatchObject({
      type: "permission_requested",
      request: {
        actions: [
          { id: "allow-once", label: "Allow", behavior: "allow" },
          { id: "reject-once", label: "Reject", behavior: "deny" },
        ],
      },
    });
    if (requested?.type !== "permission_requested") {
      throw new Error("Expected permission request");
    }

    await session.respondToPermission(requested.request.id, { behavior: "allow" });
    await expect(permission).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
  });

  test("preserves ACP chooser actions and returns the selected option", async () => {
    const session = createSessionWithConfig({
      provider: "kimi-acp",
      modeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    });
    const events: AgentStreamEvent[] = [];

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    session.subscribe((event) => events.push(event));

    const permission = session.requestPermission({
      sessionId: "session-1",
      toolCall: {
        toolCallId: "question-1",
        title: "AskUserQuestion",
        status: "pending",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Which path should Paseo take?",
            },
          },
        ],
      },
      options: [
        { optionId: "q0_opt_0", name: "Narrow fix", kind: "allow_once" },
        { optionId: "q0_opt_1", name: "Protocol fix", kind: "allow_once" },
        { optionId: "q0_skip", name: "Skip", kind: "reject_once" },
      ],
    } satisfies RequestPermissionRequest);

    await Promise.resolve();

    const requested = events.find((event) => event.type === "permission_requested");
    expect(requested).toMatchObject({
      type: "permission_requested",
      request: {
        detail: {
          type: "plain_text",
          label: "AskUserQuestion",
          text: "Which path should Paseo take?",
        },
        actions: [
          { id: "q0_opt_0", label: "Narrow fix", behavior: "allow" },
          { id: "q0_opt_1", label: "Protocol fix", behavior: "allow" },
          { id: "q0_skip", label: "Skip", behavior: "deny" },
        ],
      },
    });
    if (requested?.type !== "permission_requested") {
      throw new Error("Expected permission request");
    }

    await session.respondToPermission(requested.request.id, {
      behavior: "allow",
      selectedActionId: "q0_opt_1",
    });

    await expect(permission).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "q0_opt_1" },
    });
  });

  test("preserves ACP permission requests after invalid selected actions", async () => {
    const session = createSessionWithConfig({ provider: "generic-acp" });
    const events: AgentStreamEvent[] = [];

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    session.subscribe((event) => events.push(event));

    const permission = session.requestPermission({
      sessionId: "session-1",
      toolCall: {
        toolCallId: "tool-1",
        title: "Edit file",
        kind: "edit",
        status: "pending",
      },
      options: [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    } satisfies RequestPermissionRequest);

    await Promise.resolve();

    const requested = events.find((event) => event.type === "permission_requested");
    if (requested?.type !== "permission_requested") {
      throw new Error("Expected permission request");
    }

    await expect(
      session.respondToPermission(requested.request.id, {
        behavior: "allow",
        selectedActionId: "",
      }),
    ).rejects.toThrow("does not exist");
    expect(session.getPendingPermissions()).toHaveLength(1);

    await expect(
      session.respondToPermission(requested.request.id, {
        behavior: "deny",
        selectedActionId: "allow-once",
      }),
    ).rejects.toThrow("does not match 'deny' behavior");
    expect(session.getPendingPermissions()).toHaveLength(1);

    await session.respondToPermission(requested.request.id, {
      behavior: "deny",
      selectedActionId: "reject-once",
    });
    await expect(permission).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
  });

  test("auto-accepts ACP permission requests when the shared feature is enabled", async () => {
    const session = createSessionWithConfig({
      provider: "cursor-acp",
      providerOptions: { auto_accept: true },
    });
    const events: Array<{ type: string }> = [];

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    session.subscribe((event) => events.push(event as { type: string }));

    await expect(
      session.requestPermission({
        sessionId: "session-1",
        toolCall: {
          toolCallId: "tool-1",
          title: "Edit file",
          kind: "edit",
          status: "pending",
        },
        options: [
          { optionId: "allow-once", name: "Allow", kind: "allow_once" },
          { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      } satisfies RequestPermissionRequest),
    ).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
    expect(events).not.toContainEqual(expect.objectContaining({ type: "permission_requested" }));
    expect(session.getPendingPermissions()).toEqual([]);
  });

  test("does not auto-accept ACP chooser requests", async () => {
    const session = createSessionWithConfig({
      provider: "kimi-acp",
      providerOptions: { auto_accept: true },
    });
    const events: AgentStreamEvent[] = [];

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    session.subscribe((event) => events.push(event));

    const permission = session.requestPermission({
      sessionId: "session-1",
      toolCall: {
        toolCallId: "question-1",
        title: "AskUserQuestion",
        status: "pending",
      },
      options: [
        { optionId: "q0_opt_0", name: "Narrow fix", kind: "allow_once" },
        { optionId: "q0_opt_1", name: "Protocol fix", kind: "allow_once" },
        { optionId: "q0_skip", name: "Skip", kind: "reject_once" },
      ],
    } satisfies RequestPermissionRequest);

    await Promise.resolve();

    const requested = events.find((event) => event.type === "permission_requested");
    expect(requested).toMatchObject({
      type: "permission_requested",
      request: {
        actions: [
          { id: "q0_opt_0", label: "Narrow fix", behavior: "allow" },
          { id: "q0_opt_1", label: "Protocol fix", behavior: "allow" },
          { id: "q0_skip", label: "Skip", behavior: "deny" },
        ],
      },
    });
    if (requested?.type !== "permission_requested") {
      throw new Error("Expected permission request");
    }

    await session.respondToPermission(requested.request.id, {
      behavior: "allow",
      selectedActionId: "q0_opt_0",
    });
    await expect(permission).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "q0_opt_0" },
    });
  });

  test("starts auto-accepting permissions when the shared feature is toggled on", async () => {
    const session = createSessionWithConfig({ provider: "generic-acp" });
    const internals = asInternals<ACPSessionInternals>(session);
    internals.sessionId = "session-1";
    internals.connection = fakeACPConnection();

    await session.applyOptions({ auto_accept: true });

    await expect(
      session.requestPermission({
        sessionId: "session-1",
        toolCall: {
          toolCallId: "tool-1",
          title: "Run command",
          kind: "execute",
          status: "pending",
        },
        options: [{ optionId: "allow-always", name: "Always allow", kind: "allow_always" }],
      } satisfies RequestPermissionRequest),
    ).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-always" },
    });
  });

  test("surfaces an ACP permission when auto-accept has no allow option", async () => {
    const session = createSessionWithConfig({ providerOptions: { auto_accept: true } });
    const events: Array<{ type: string; request?: { id: string } }> = [];
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    session.subscribe((event) => events.push(event as { type: string; request?: { id: string } }));

    const permission = session.requestPermission({
      sessionId: "session-1",
      toolCall: {
        toolCallId: "tool-1",
        title: "Unavailable approval",
        kind: "other",
        status: "pending",
      },
      options: [{ optionId: "reject-once", name: "Reject", kind: "reject_once" }],
    } satisfies RequestPermissionRequest);
    await Promise.resolve();

    const requested = events.find((event) => event.type === "permission_requested");
    expect(requested?.request?.id).toEqual(expect.any(String));
    await session.respondToPermission(requested!.request!.id, { behavior: "deny" });
    await expect(permission).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "reject-once" },
    });
  });

  test("maps Copilot Allow All mode to allow_all ACP config on session start", async () => {
    const setSessionConfigOption = vi.fn(async () => ({
      configOptions: [
        copilotModeConfigOption("https://agentclientprotocol.com/protocol/session-modes#agent"),
        copilotAllowAllConfigOption("on"),
      ],
    }));
    const setSessionMode = vi.fn(async () => undefined);
    const session = createCopilotSessionWithConfig(COPILOT_ALLOW_ALL_MODE_ID);
    const { internals } = prepareConfiguredOverrideSession(session, {
      currentMode: "https://agentclientprotocol.com/protocol/session-modes#agent",
      availableModes: COPILOT_MODES,
      configOptions: [
        copilotModeConfigOption("https://agentclientprotocol.com/protocol/session-modes#agent"),
        copilotAllowAllConfigOption("off"),
      ],
      connection: { setSessionConfigOption, setSessionMode },
    });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    await internals.applyConfiguredOverrides();
    unsubscribe();

    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "allow_all",
      value: "on",
    });
    // Allow All is agent mode with permissions pre-granted, so it has to leave
    // whatever mode the session is in, not just flip the flag.
    expect(setSessionMode).toHaveBeenCalledWith({
      sessionId: "session-1",
      modeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    });
    await expect(session.getCurrentMode()).resolves.toBe(COPILOT_ALLOW_ALL_MODE_ID);
    expect(events.some((event) => event.type === "permission_requested")).toBe(false);
  });

  test("accepts Copilot's legacy autopilot mode ID as Allow All", async () => {
    const setSessionConfigOption = vi.fn(async () => ({
      configOptions: [
        copilotModeConfigOption("https://agentclientprotocol.com/protocol/session-modes#agent"),
        copilotAllowAllConfigOption("on"),
      ],
    }));
    const setSessionMode = vi.fn(async () => undefined);
    const session = createCopilotSessionWithConfig();
    prepareConfiguredOverrideSession(session, {
      currentMode: "https://agentclientprotocol.com/protocol/session-modes#agent",
      availableModes: COPILOT_MODES,
      configOptions: [
        copilotModeConfigOption("https://agentclientprotocol.com/protocol/session-modes#agent"),
        copilotAllowAllConfigOption("off"),
      ],
      connection: { setSessionConfigOption, setSessionMode },
    });

    await session.setMode("https://agentclientprotocol.com/protocol/session-modes#autopilot");

    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "allow_all",
      value: "on",
    });
    // Allow All is agent mode with permissions pre-granted, so it has to leave
    // whatever mode the session is in, not just flip the flag.
    expect(setSessionMode).toHaveBeenCalledWith({
      sessionId: "session-1",
      modeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    });
    await expect(session.getCurrentMode()).resolves.toBe(COPILOT_ALLOW_ALL_MODE_ID);
  });

  test("switching Copilot away from Allow All turns allow_all off before setting the ACP mode", async () => {
    const setSessionConfigOption = vi.fn(async (input: { value: string }) => ({
      configOptions: [
        copilotModeConfigOption("https://agentclientprotocol.com/protocol/session-modes#agent"),
        copilotAllowAllConfigOption(input.value === "on" ? "on" : "off"),
      ],
    }));
    const setSessionMode = vi.fn(async () => undefined);
    const session = createCopilotSessionWithConfig(COPILOT_ALLOW_ALL_MODE_ID);
    prepareConfiguredOverrideSession(session, {
      currentMode: COPILOT_ALLOW_ALL_MODE_ID,
      availableModes: COPILOT_MODES,
      configOptions: [
        copilotModeConfigOption(COPILOT_ALLOW_ALL_MODE_ID),
        copilotAllowAllConfigOption("on"),
      ],
      connection: { setSessionConfigOption, setSessionMode },
    });

    await session.setMode("https://agentclientprotocol.com/protocol/session-modes#agent");

    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "allow_all",
      value: "off",
    });
    expect(setSessionMode).toHaveBeenCalledWith({
      sessionId: "session-1",
      modeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    });
  });

  test("trusts Copilot allow_all config updates as the current mode source", async () => {
    const session = createCopilotSessionWithConfig();
    const internals = asInternals<ACPSessionInternals>(session);

    const events = await internals.translateSessionUpdate({
      sessionUpdate: "config_option_update",
      configOptions: [
        copilotModeConfigOption("https://agentclientprotocol.com/protocol/session-modes#agent"),
        copilotAllowAllConfigOption("on"),
      ],
    });

    expect(events).toMatchObject([
      {
        type: "mode_changed",
        provider: "copilot",
        currentModeId: COPILOT_ALLOW_ALL_MODE_ID,
        availableModes: expect.arrayContaining([
          expect.objectContaining({ id: COPILOT_ALLOW_ALL_MODE_ID, label: "Allow All" }),
        ]),
      },
    ]);
    await expect(session.getCurrentMode()).resolves.toBe(COPILOT_ALLOW_ALL_MODE_ID);
  });

  test("exposes Copilot custom agents as a select feature", () => {
    const session = createCopilotSessionWithConfig();
    const internals = asInternals<ACPSessionInternals>(session);
    internals.configOptions = [copilotAgentConfigOption("")];

    expect(session.controls).toEqual([
      expect.objectContaining({ type: "toggle", key: "auto_accept" }),
      {
        type: "select",
        key: "agent",
        label: "Agent",
        description: "Use a Copilot custom agent profile",
        tooltip: "Select Copilot agent",
        icon: undefined,
        choices: [
          { value: "", label: "Default", description: undefined },
          { value: "Probe Agent", label: "Probe Agent", description: "Temporary probe agent" },
        ],
      },
    ]);
  });

  test("applies configured Copilot custom agent before the first turn", async () => {
    const setSessionConfigOption = vi.fn(async () => ({
      configOptions: [copilotAgentConfigOption("Probe Agent")],
    }));
    const session = createCopilotSessionWithConfig(null, { agent: "Probe Agent" });
    const { internals } = prepareConfiguredOverrideSession(session, {
      configOptions: [copilotAgentConfigOption("")],
      connection: { setSessionConfigOption },
    });

    await internals.applyConfiguredOverrides();

    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "agent",
      value: "Probe Agent",
    });
    expect(session.controls).toEqual([
      expect.objectContaining({ key: "auto_accept" }),
      expect.objectContaining({ key: "agent" }),
    ]);
  });

  test("sets Copilot custom agent through ACP config options", async () => {
    const setSessionConfigOption = vi.fn(async () => ({
      configOptions: [copilotAgentConfigOption("Probe Agent")],
    }));
    const session = createCopilotSessionWithConfig();
    prepareConfiguredOverrideSession(session, {
      configOptions: [copilotAgentConfigOption("")],
      connection: { setSessionConfigOption },
    });

    await session.applyOptions({ agent: "Probe Agent" });

    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "agent",
      value: "Probe Agent",
    });
    expect(session.controls).toEqual([
      expect.objectContaining({ key: "auto_accept" }),
      expect.objectContaining({ key: "agent" }),
    ]);
  });
});

describe("ACPAgentSession against an ACP agent", () => {
  const fakeAgentPath = fileURLToPath(new URL("./test-utils/fake-acp-agent.mjs", import.meta.url));
  const sessions: ACPAgentSession[] = [];

  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((session) => session.close()));
  });

  function thoughtOption(currentValue: string): SessionConfigOption {
    return {
      id: "thought",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue,
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    };
  }

  async function openSession(input: {
    agent?: string;
    scenario?: Record<string, unknown>;
    providerOptions?: Record<string, unknown>;
  }): Promise<{ session: ACPAgentSession; optionEvents: AgentStreamEvent[] }> {
    const scenario = {
      options: [copilotAgentConfigOption(input.agent ?? ""), thoughtOption("low")],
      ...input.scenario,
    };
    await mkdir("/tmp/paseo-acp-test", { recursive: true });
    const session = createCopilotSessionWithConfig(null, input.providerOptions, [
      process.execPath,
      fakeAgentPath,
      JSON.stringify(scenario),
    ]);
    sessions.push(session);
    const optionEvents: AgentStreamEvent[] = [];
    session.subscribe((event) => {
      if (event.type === "options_changed") optionEvents.push(event);
    });
    await session.initializeNewSession();
    return { session, optionEvents };
  }

  test("preserves pending, in-progress and completed plan entries on the timeline", async () => {
    const { session } = await openSession({});
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: "Read", status: "completed", priority: "medium" },
          { content: "Implement", status: "in_progress", priority: "high" },
          { content: "Verify", status: "pending", priority: "medium" },
        ],
      },
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: {
          type: "todo",
          items: [
            { text: "Read", completed: true, status: "completed" },
            { text: "Implement", completed: false, status: "in_progress" },
            { text: "Verify", completed: false, status: "pending" },
          ],
        },
      }),
    );
  });

  test("Copilot keeps the chosen default on the first turn", async () => {
    const scenario = {
      options: [selectConfigOption("model", ["sonnet", "luna"])],
      startupModel: "luna",
    };
    const client = new CopilotACPAgentClient({
      logger: createTestLogger(),
      runtimeSettings: {
        command: {
          mode: "replace",
          argv: [process.execPath, fakeAgentPath, JSON.stringify(scenario)],
        },
      },
    });
    const session = await client.createSession({
      provider: "copilot",
      cwd: process.cwd(),
      model: "sonnet",
    });
    try {
      await session.run("hello");
      expect((await session.getRuntimeInfo()).model).toBe("sonnet");
    } finally {
      await session.close();
    }
  });

  test("a select the agent opened differently from the options is the open patch, not an event", async () => {
    const { session, optionEvents } = await openSession({
      providerOptions: { agent: "Probe Agent" },
      scenario: { answers: { agent: "" } },
    });

    expect(session.openOptionsPatch).toEqual({ agent: "" });
    expect(optionEvents).toEqual([]);
  });

  test("a select the agent opened with that nobody set is in the open patch", async () => {
    const { session, optionEvents } = await openSession({ agent: "Probe Agent" });

    expect(session.openOptionsPatch).toEqual({ agent: "Probe Agent" });
    expect(optionEvents).toEqual([]);
  });

  test("a notification that arrives before the open write is answered is not an event", async () => {
    const { session, optionEvents } = await openSession({
      providerOptions: { agent: "Probe Agent" },
      scenario: { onWrite: "notify-first" },
    });

    expect(session.openOptionsPatch).toEqual({});
    expect(optionEvents).toEqual([]);
  });

  test("applying a patch returns the selects that ended up different and emits nothing", async () => {
    const { session, optionEvents } = await openSession({ scenario: { answers: { agent: "" } } });

    await expect(session.applyOptions({ agent: "Probe Agent" })).resolves.toEqual({ agent: "" });
    expect(optionEvents).toEqual([]);
  });

  test("a notification that arrives before the apply write is answered is not an event", async () => {
    const { session, optionEvents } = await openSession({ scenario: { onWrite: "notify-first" } });

    await expect(session.applyOptions({ agent: "Probe Agent" })).resolves.toEqual({});
    expect(optionEvents).toEqual([]);
  });

  test("a rejected apply reports what the agent moved before refusing, since nothing is stored", async () => {
    const { session, optionEvents } = await openSession({
      scenario: { onWrite: "notify-then-reject" },
    });

    await expect(session.applyOptions({ agent: "Probe Agent" })).rejects.toThrow(/write refused/);
    expect(optionEvents).toEqual([
      { type: "options_changed", provider: "copilot", patch: { agent: "Probe Agent" } },
    ]);
  });

  test("a removal writes the select's empty choice and returns it, since the options hold what the session runs", async () => {
    const { session, optionEvents } = await openSession({ agent: "Probe Agent" });

    await expect(session.applyOptions({ agent: null })).resolves.toEqual({ agent: "" });
    expect(optionEvents).toEqual([]);
  });

  test("a removal of a select already on its empty choice returns that choice too", async () => {
    const { session } = await openSession({ agent: "" });

    await expect(session.applyOptions({ agent: null })).resolves.toEqual({ agent: "" });
  });

  test("rejects a live auto_accept the creation schema would reject, and writes nothing", async () => {
    const { session, optionEvents } = await openSession({
      scenario: { onWrite: "notify-then-reject" },
    });

    await expect(
      session.applyOptions({ auto_accept: "yes", agent: "Probe Agent" }),
    ).rejects.toThrow(/auto_accept/);
    expect(optionEvents).toEqual([]);
  });

  test("forwards a select the agent changes on its own", async () => {
    const { session, optionEvents } = await openSession({
      scenario: { moves: { thought: { agent: "Probe Agent" } } },
    });

    await session.setThinkingOption("high");

    await vi.waitFor(() =>
      expect(optionEvents).toEqual([
        { type: "options_changed", provider: "copilot", patch: { agent: "Probe Agent" } },
      ]),
    );
  });

  test("a select that appears after startup is reported with its native value", async () => {
    const { session, optionEvents } = await openSession({
      scenario: {
        options: [thoughtOption("low")],
        adds: { thought: [copilotAgentConfigOption("Probe Agent")] },
      },
    });
    expect(session.openOptionsPatch).toEqual({});

    await session.setThinkingOption("high");

    await vi.waitFor(() =>
      expect(optionEvents).toEqual([
        { type: "options_changed", provider: "copilot", patch: { agent: "Probe Agent" } },
      ]),
    );
  });
});

describe("deriveModelDefinitionsFromACP", () => {
  test("attaches shared thinking options to ACP model state", () => {
    const result = deriveModelDefinitionsFromACP(
      "claude-acp",
      {
        availableModels: [
          { modelId: "haiku", name: "Haiku", description: "Fast" },
          { modelId: "sonnet", name: "Sonnet", description: "Balanced" },
        ],
        currentModelId: "haiku",
      },
      [
        {
          id: "reasoning",
          name: "Reasoning",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
    );

    expect(result).toEqual([
      {
        provider: "claude-acp",
        id: "haiku",
        label: "Haiku",
        description: "Fast",
        isDefault: true,
        thinkingOptions: [
          {
            id: "low",
            label: "Low",
            description: undefined,
            isDefault: false,
            metadata: undefined,
          },
          {
            id: "medium",
            label: "Medium",
            description: undefined,
            isDefault: true,
            metadata: undefined,
          },
          {
            id: "high",
            label: "High",
            description: undefined,
            isDefault: false,
            metadata: undefined,
          },
        ],
        defaultThinkingOptionId: "medium",
      },
      {
        provider: "claude-acp",
        id: "sonnet",
        label: "Sonnet",
        description: "Balanced",
        isDefault: false,
        thinkingOptions: [
          {
            id: "low",
            label: "Low",
            description: undefined,
            isDefault: false,
            metadata: undefined,
          },
          {
            id: "medium",
            label: "Medium",
            description: undefined,
            isDefault: true,
            metadata: undefined,
          },
          {
            id: "high",
            label: "High",
            description: undefined,
            isDefault: false,
            metadata: undefined,
          },
        ],
        defaultThinkingOptionId: "medium",
      },
    ]);
  });

  test("gives a model that reports its own reasoning levels those levels and default", () => {
    const models = deriveModelDefinitionsFromACP(
      "acp",
      {
        currentModelId: "startup",
        availableModels: [
          { modelId: "startup", name: "Startup" },
          {
            modelId: "other",
            name: "Other",
            _meta: {
              reasoningEffort: "xhigh",
              reasoningEfforts: [
                { id: "high", label: "High" },
                { id: "xhigh", label: "Extra high" },
              ],
            },
          },
        ],
      },
      [selectConfigOption("thought_level", ["none", "low"], "low")],
    );

    expect(models[0]).toMatchObject({
      thinkingOptions: [{ id: "none" }, { id: "low" }],
      defaultThinkingOptionId: "low",
    });
    expect(models[1]).toMatchObject({
      thinkingOptions: [
        { id: "high", label: "High", isDefault: false },
        { id: "xhigh", label: "Extra high", isDefault: true },
      ],
      defaultThinkingOptionId: "xhigh",
    });
  });

  test("keeps thinking_levels when effortOptions is malformed", () => {
    const [model] = deriveModelDefinitionsFromACP("acp", {
      currentModelId: "other",
      availableModels: [
        {
          modelId: "other",
          name: "Other",
          _meta: { thinking_levels: ["low"], effortOptions: null },
        },
      ],
    });

    expect(model.thinkingOptions).toMatchObject([{ id: "low", label: "Low" }]);
  });

  test.each(["enabled", "high"])(
    "keeps On in effortOptions with %s selected at startup",
    (selected) => {
      const defaultId = selected === "enabled" ? "enabled" : undefined;
      const models = deriveModelDefinitionsFromACP(
        "acp",
        {
          currentModelId: "startup",
          availableModels: [
            { modelId: "startup", name: "Startup" },
            {
              modelId: "other",
              name: "Other",
              _meta: {
                effortOptions: [
                  { value: "low", name: "Low" },
                  { value: "xhigh", name: "X-High" },
                ],
              },
            },
          ],
        },
        [selectConfigOption("thought_level", ["high", "enabled"], selected)],
      );

      expect(models[1]).toMatchObject({
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "xhigh", label: "X-High" },
          { id: "enabled", isDefault: selected === "enabled" },
        ],
        defaultThinkingOptionId: defaultId,
      });
    },
  );

  test("uses the wire value and a model's marked default when no reasoningEffort is provided", () => {
    const models = deriveModelDefinitionsFromACP("acp", {
      currentModelId: "current",
      availableModels: [
        {
          modelId: "current",
          name: "Current",
          _meta: {
            reasoningEfforts: [
              {
                id: "display-id",
                value: "wire/id@large",
                label: "Custom",
                default: true,
              },
            ],
          },
        },
      ],
    });

    expect(models[0]).toMatchObject({
      thinkingOptions: [{ id: "wire/id@large", label: "Custom", isDefault: true }],
      defaultThinkingOptionId: "wire/id@large",
    });
  });

  test.each([{ supportsReasoningEffort: false }, { reasoningEfforts: [] }])(
    "shows no thinking options for a model that reports none: %j",
    (metadata) => {
      const models = deriveModelDefinitionsFromACP(
        "acp",
        {
          currentModelId: "current",
          availableModels: [{ modelId: "current", name: "Current", _meta: metadata }],
        },
        [selectConfigOption("thought_level", ["low", "high"], "high")],
      );

      expect(models[0].thinkingOptions).toBeUndefined();
      expect(models[0].defaultThinkingOptionId).toBeUndefined();
    },
  );

  test.each([
    { supportsReasoningEffort: true },
    { effortOptions: [{ value: "high", name: 42 }] },
    { reasoningEfforts: [{ id: "high", label: "High", description: 42 }] },
    {
      reasoningEfforts: [
        { id: "high", label: "High" },
        { id: "high", label: "Duplicate" },
      ],
    },
  ])(
    "keeps session thinking options when a model's reasoning table is unusable: %j",
    (metadata) => {
      const models = deriveModelDefinitionsFromACP(
        "acp",
        {
          currentModelId: "default",
          availableModels: [
            { modelId: "default", name: "Default" },
            { modelId: "other", name: "Other", _meta: metadata },
          ],
        },
        [selectConfigOption("thought_level", ["off", "on"], "on")],
      );

      expect(models[1]).toMatchObject({
        thinkingOptions: [{ id: "off" }, { id: "on" }],
        defaultThinkingOptionId: "on",
      });
    },
  );
});

describe("ACPAgentClient modelTransformer", () => {
  test("applies modelTransformer after deriving ACP models", async () => {
    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
          connection: fakeACPConnection({
            newSession: vi.fn().mockResolvedValue({
              models: {
                availableModels: [
                  {
                    modelId: "openrouter/openai/gpt-4.1-mini",
                    name: "openrouter/openai/gpt-4.1-mini",
                    description: null,
                  },
                ],
                currentModelId: "openrouter/openai/gpt-4.1-mini",
              },
              configOptions: [],
            }),
          }),
          initialize: { agentCapabilities: {} },
        } as unknown as SpawnedACPProcess;
      }

      protected override async closeProbe(): Promise<void> {}
    }

    const client = new TestACPAgentClient({
      provider: "pi",
      logger: createTestLogger(),
      defaultCommand: ["test-acp"],
      modelTransformer: (models) =>
        models.map((model) => ({
          ...model,
          label: model.label.split("/").at(-1) ?? model.label,
          description: model.id,
        })),
    });

    await expect(
      client.fetchCatalog({ scope: "workspace", cwd: "/tmp/acp-models", force: false }),
    ).resolves.toEqual({
      models: [
        {
          provider: "pi",
          id: "openrouter/openai/gpt-4.1-mini",
          label: "gpt-4.1-mini",
          description: "openrouter/openai/gpt-4.1-mini",
          isDefault: true,
          thinkingOptions: undefined,
          defaultThinkingOptionId: undefined,
        },
      ],
      modes: [],
    });
  });
});

describe("ACPAgentClient catalog discovery without a model resolver", () => {
  test.each(["magpie/workbuddy/deepseek-v4.1-flash", "grok-4.7"])(
    "reads each exact model's reasoning metadata through the ACP response schema with default %s without switching models",
    async (currentModelId) => {
      const requests: string[] = [];
      const response: SessionStateResponse = {
        sessionId: "catalog-session",
        models: {
          currentModelId,
          availableModels: [
            {
              modelId: "grok-4.7",
              name: "Grok 4.7",
              _meta: {
                supportsReasoningEffort: true,
                reasoningEffort: "high",
                reasoningEfforts: [
                  { id: "xhigh", value: "xhigh", label: "Extra High", default: false },
                  { id: "high", value: "high", label: "High", default: true },
                  { id: "medium", value: "medium", label: "Medium", default: false },
                  { id: "low", value: "low", label: "Low", default: false },
                ],
              },
            },
            {
              modelId: "magpie/codex/gpt-6.1-sol",
              name: "Sol",
              _meta: {
                supportsReasoningEffort: true,
                reasoningEffort: "low",
                reasoningEfforts: [
                  { id: "low", value: "low", label: "Low", description: null, default: false },
                  { id: "medium", value: "medium", label: "Medium", default: false },
                  { id: "high", value: "high", label: "High", default: false },
                  { id: "xhigh", value: "xhigh", label: "X-High", default: false },
                  { id: "max", value: "max", label: "Max", default: false },
                ],
              },
            },
            {
              modelId: "magpie/workbuddy/deepseek-v4.1-flash",
              name: "DeepSeek",
              _meta: {
                supportsReasoningEffort: true,
                reasoningEffort: "high",
                reasoningEfforts: [
                  { id: "none", value: "none", label: "None", default: false },
                  { id: "low", value: "low", label: "Low", default: false },
                  { id: "high", value: "high", label: "High", default: false },
                  { id: "max", value: "max", label: "Max", default: false },
                ],
              },
            },
          ],
        },
        configOptions: [
          selectConfigOption(
            "thought_level",
            currentModelId === "grok-4.7"
              ? ["xhigh", "high", "medium", "low"]
              : ["none", "low", "high", "max"],
            currentModelId === "grok-4.7" ? "medium" : "high",
          ),
          selectConfigOption("mode", ["https://example.com/modes#agent"]),
        ],
      };
      const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
      const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
      const agentConnection = acpAgent()
        .onRequest(methods.agent.initialize, async () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: {},
        }))
        .onRequest(methods.agent.session.new, async ({ params: { cwd } }) => {
          requests.push(`session/new:${cwd}`);
          return response;
        })
        .onRequest(methods.agent.session.setConfigOption, async () => {
          throw new Error("Catalog discovery must not change the selected model");
        })
        .onRequest(methods.agent.session.prompt, async () => {
          throw new Error("Catalog discovery must not send a prompt");
        })
        .onRequest(methods.agent.authenticate, async () => ({}))
        .onNotification(methods.agent.session.cancel, async () => {})
        .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
      const connection = acpClient()
        .onRequest(methods.client.session.requestPermission, async () => ({
          outcome: { outcome: "cancelled" },
        }))
        .onNotification(methods.client.session.update, async () => {})
        .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
      const initialize = await connection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
      });
      class CatalogClient extends GenericACPAgentClient {
        protected override async spawnProcess(): Promise<SpawnedACPProcess> {
          return { child: createProbeChildStub(), connection, initialize };
        }
        protected override async closeProbe(): Promise<void> {
          requests.push("close");
        }
      }
      const client = new CatalogClient({
        logger: createTestLogger(),
        command: ["test-acp"],
        providerId: "grok",
      });

      const catalog = await client.fetchCatalog({
        scope: "workspace",
        cwd: "/tmp/sc/.worktrees/model-options",
      });

      const modelOptions = [];
      for (const model of catalog.models) {
        modelOptions.push({
          id: model.id,
          isDefault: model.isDefault,
          thinking: model.thinkingOptions?.map((option) => option.id),
          defaultThinkingOptionId: model.defaultThinkingOptionId,
        });
      }
      expect(modelOptions).toEqual([
        {
          id: "grok-4.7",
          isDefault: currentModelId === "grok-4.7",
          thinking: ["xhigh", "high", "medium", "low"],
          defaultThinkingOptionId: currentModelId === "grok-4.7" ? "medium" : "high",
        },
        {
          id: "magpie/codex/gpt-6.1-sol",
          isDefault: false,
          thinking: ["low", "medium", "high", "xhigh", "max"],
          defaultThinkingOptionId: "low",
        },
        {
          id: "magpie/workbuddy/deepseek-v4.1-flash",
          isDefault: currentModelId === "magpie/workbuddy/deepseek-v4.1-flash",
          thinking: ["none", "low", "high", "max"],
          defaultThinkingOptionId: "high",
        },
      ]);
      expect(catalog.models[1].thinkingOptions?.[0]).toMatchObject({
        id: "low",
        label: "Low",
        isDefault: true,
        description: undefined,
      });
      expect(catalog.modes.map(({ id }) => id)).toEqual(["https://example.com/modes#agent"]);
      expect(requests).toEqual(["session/new:/tmp/sc/.worktrees/model-options", "close"]);
      expect(agentConnection.signal.aborted).toBe(false);
    },
  );

  test("never switches models during catalog discovery even with multiple models and a thinking picker", async () => {
    // Model discovery extensions live on providers that opt in. The base
    // client ships no catalog model resolver, so a slow or nonconforming ACP can't
    // stall its catalog probe on extra setSessionConfigOption round trips.
    const setSessionConfigOption = vi.fn();

    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
          connection: fakeACPConnection({
            newSession: vi.fn().mockResolvedValue({
              sessionId: "session-1",
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "model-a",
                  options: [
                    { value: "model-a", name: "Model A" },
                    { value: "model-b", name: "Model B" },
                  ],
                },
                {
                  id: "thinking",
                  name: "Thinking",
                  category: "thought_level",
                  type: "select",
                  currentValue: "off",
                  options: [
                    { value: "off", name: "Off" },
                    { value: "on", name: "On" },
                  ],
                },
              ],
            }),
            setSessionConfigOption,
          }),
          initialize: { agentCapabilities: {} },
        } as unknown as SpawnedACPProcess;
      }

      protected override async closeProbe(): Promise<void> {}
    }

    const client = new TestACPAgentClient({
      provider: "acp",
      logger: createTestLogger(),
      defaultCommand: ["acp-agent"],
      defaultModes: [],
    });

    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/acp-generic-catalog",
      force: false,
    });

    expect(setSessionConfigOption).not.toHaveBeenCalled();
    expect(catalog.models.map((model) => model.id)).toEqual(["model-a", "model-b"]);
  });
});

describe("ACPAgentClient config features", () => {
  test("enables Auto Accept for unattended ACP creation", () => {
    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: ["generic-acp", "acp"],
    });

    expect(
      client.resolveCreateConfig({
        provider: "generic-acp",
        requestedMode: undefined,
        providerOptions: { provider_feature: "kept" },
        parent: null,
        unattended: true,
        availableModes: [],
      }),
    ).toEqual({
      modeId: undefined,
      providerOptions: { provider_feature: "kept", auto_accept: true },
    });
  });

  test("preserves an explicit Auto Accept override for unattended ACP creation", () => {
    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: ["generic-acp", "acp"],
    });

    expect(
      client.resolveCreateConfig({
        provider: "generic-acp",
        requestedMode: undefined,
        providerOptions: { auto_accept: false },
        parent: null,
        unattended: true,
        availableModes: [],
      }),
    ).toEqual({ modeId: undefined, providerOptions: { auto_accept: false } });
  });

  test("maps an unattended cross-provider parent to ACP Auto Accept", () => {
    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: ["generic-acp", "acp"],
    });

    expect(
      client.resolveCreateConfig({
        provider: "generic-acp",
        requestedMode: undefined,
        providerOptions: undefined,
        parent: {
          provider: "claude",
          modeId: "bypassPermissions",
          isUnattended: true,
        },
        unattended: false,
        availableModes: [{ id: "agent", label: "Agent" }],
      }),
    ).toEqual({ modeId: undefined, providerOptions: { auto_accept: true } });
  });

  test("treats Auto Accept as an unattended ACP configuration", () => {
    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: ["generic-acp", "acp"],
    });

    expect(
      client.isCreateConfigUnattended({
        modeId: null,
        config: {
          provider: "generic-acp",
          cwd: "/tmp/acp-features",
          providerOptions: { auto_accept: true },
        },
        availableModes: [],
      }),
    ).toBe(true);
  });

  test("exposes Auto Accept for every ACP provider without starting a probe", async () => {
    const client = new ACPAgentClient({
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: ["generic-acp", "acp"],
    });

    await expect(
      client.listControls({
        provider: "generic-acp",
        cwd: "/tmp/acp-features",
        providerOptions: { auto_accept: true },
      }),
    ).resolves.toEqual({
      controls: [
        expect.objectContaining({ type: "toggle", key: "auto_accept", label: "Auto Accept" }),
      ],
      options: { auto_accept: true },
    });
  });

  test("derives controls from configured ACP select options", async () => {
    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
          connection: fakeACPConnection({
            newSession: vi.fn().mockResolvedValue({
              sessionId: "session-1",
              configOptions: [copilotAgentConfigOption("Probe Agent")],
            }),
          }),
          initialize: { agentCapabilities: {} },
        } as unknown as SpawnedACPProcess;
      }

      protected override async closeProbe(): Promise<void> {}
    }

    const client = new TestACPAgentClient({
      provider: "copilot",
      logger: createTestLogger(),
      defaultCommand: ["copilot", "--acp"],
      configFeatureOptions: [COPILOT_AGENT_FEATURE_OPTION],
    });

    // The select nobody set reads as the agent opened it.
    await expect(
      client.listControls({
        provider: "copilot",
        cwd: "/tmp/acp-features",
      }),
    ).resolves.toEqual({
      controls: [
        expect.objectContaining({ type: "toggle", key: "auto_accept" }),
        expect.objectContaining({
          type: "select",
          key: "agent",
          choices: [
            expect.objectContaining({ value: "", label: "Default" }),
            expect.objectContaining({ value: "Probe Agent", label: "Probe Agent" }),
          ],
        }),
      ],
      options: { agent: "Probe Agent" },
    });
  });
});

describe("ACPAgentClient sessionResponseTransformer", () => {
  class TestACPAgentClient extends ACPAgentClient {
    protected override async spawnProcess(): Promise<SpawnedACPProcess> {
      const response: SessionStateResponse = {
        sessionId: "session-1",
        modes: {
          availableModes: [{ id: "raw", name: "Raw", description: "Before transform" }],
          currentModeId: "raw",
        },
        models: null,
        configOptions: [],
      };

      return {
        child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
        connection: fakeACPConnection({
          newSession: vi.fn().mockResolvedValue(response),
        }),
        initialize: { agentCapabilities: {} },
      } as unknown as SpawnedACPProcess;
    }

    protected override async closeProbe(): Promise<void> {}
  }

  test("applies sessionResponseTransformer before deriving catalog modes", async () => {
    const client = new TestACPAgentClient({
      provider: "claude-acp",
      logger: createTestLogger(),
      defaultCommand: ["claude", "--acp"],
      defaultModes: [],
      sessionResponseTransformer: (response) => ({
        ...response,
        modes: {
          availableModes: [{ id: "review", name: "Review", description: "After transform" }],
          currentModeId: "review",
        },
      }),
    });

    await expect(
      client.fetchCatalog({ scope: "workspace", cwd: "/tmp/acp-modes", force: false }),
    ).resolves.toEqual({
      models: [],
      modes: [
        {
          id: "review",
          label: "Review",
          description: "After transform",
        },
      ],
    });
  });
});

describe("ACPAgentClient fetchCatalog", () => {
  test("passes the requested cwd to the catalog probe", async () => {
    const newSession = vi.fn().mockResolvedValue({ modes: null, models: null, configOptions: [] });

    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
          connection: fakeACPConnection({ newSession }),
          initialize: { agentCapabilities: {} },
        } as unknown as SpawnedACPProcess;
      }

      protected override async closeProbe(): Promise<void> {}
    }

    const client = new TestACPAgentClient({
      provider: "pi",
      logger: createTestLogger(),
      defaultCommand: ["test-acp"],
      defaultModes: [],
    });

    await client.fetchCatalog({ scope: "workspace", cwd: "/tmp/acp-catalog-cwd", force: false });

    expect(newSession).toHaveBeenCalledWith({
      cwd: "/tmp/acp-catalog-cwd",
      mcpServers: [],
    });
  });

  test("returns an empty modes array when no ACP modes are reported and fallback modes are empty", async () => {
    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
          connection: fakeACPConnection({
            newSession: vi.fn().mockResolvedValue({
              modes: null,
              configOptions: [
                {
                  id: "thought_level",
                  name: "Thinking",
                  category: "thought_level",
                  type: "select",
                  currentValue: "medium",
                  options: [
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                  ],
                },
              ],
            }),
          }),
          initialize: { agentCapabilities: {} },
        } as unknown as SpawnedACPProcess;
      }

      protected override async closeProbe(): Promise<void> {}
    }

    const client = new TestACPAgentClient({
      provider: "pi",
      logger: createTestLogger(),
      defaultCommand: ["test-acp"],
      defaultModes: [],
    });

    await expect(
      client.fetchCatalog({ scope: "workspace", cwd: "/tmp/acp-modes", force: false }),
    ).resolves.toEqual({
      models: [],
      modes: [],
    });
  });
});

describe("ACPAgentClient listImportableSessions", () => {
  test("omits hidden prompts from import previews", async () => {
    class TestClient extends ACPAgentClient {
      protected override async spawnProcess(
        _env?: Record<string, string>,
        options?: { client?: Pick<ACPAgentSession, "sessionUpdate"> },
      ): Promise<SpawnedACPProcess> {
        const client = options!.client!;
        return {
          child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
          connection: fakeACPConnection({
            listSessions: async () => ({
              sessions: [{ sessionId: "s1", cwd: "/tmp", title: null, updatedAt: null }],
              nextCursor: null,
            }),
            loadSession: async () => {
              for (const update of [
                { sessionUpdate: "user_message_chunk", content: { type: "text", text: "First" } },
                {
                  sessionUpdate: "user_message_chunk",
                  content: { type: "text", text: "secret" },
                  _meta: { hideFromScrollback: true },
                },
                { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Last" } },
              ] as SessionUpdate[]) {
                await client.sessionUpdate({ sessionId: "s1", update });
              }
              return {};
            },
          }),
          initialize: {
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
          },
        } as unknown as SpawnedACPProcess;
      }
      protected override async closeProbe(): Promise<void> {}
    }
    const client = new TestClient({
      provider: "grok",
      logger: createTestLogger(),
      defaultCommand: ["grok"],
      defaultModes: [],
    });
    const sessions = await client.listImportableSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ firstPromptPreview: "First", lastPromptPreview: "Last" });
  });

  function makeClient(args: { listSessions: ReturnType<typeof vi.fn>; supportsList?: boolean }) {
    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
          connection: fakeACPConnection({ listSessions: args.listSessions }),
          initialize: {
            agentCapabilities:
              args.supportsList === false ? {} : { sessionCapabilities: { list: {} } },
          },
        } as unknown as SpawnedACPProcess;
      }

      protected override async closeProbe(): Promise<void> {}
    }

    return new TestACPAgentClient({
      provider: "kimi",
      logger: createTestLogger(),
      defaultCommand: ["kimi", "acp"],
      defaultModes: [],
    });
  }

  test("forwards the requested cwd to session/list so the agent filters by directory", async () => {
    const listSessions = vi.fn().mockResolvedValue({
      sessions: [
        {
          sessionId: "session-1",
          cwd: "/Users/moonshot",
          title: "细致查看一下本仓库内容",
          updatedAt: "2026-06-13T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    });

    const client = makeClient({ listSessions });
    const result = await client.listImportableSessions({ cwd: "/Users/moonshot", limit: 20 });

    expect(listSessions).toHaveBeenCalledWith({ cwd: "/Users/moonshot" });
    expect(result).toEqual([
      {
        providerHandleId: "session-1",
        cwd: "/Users/moonshot",
        title: "细致查看一下本仓库内容",
        firstPromptPreview: null,
        lastPromptPreview: null,
        lastActivityAt: new Date("2026-06-13T00:00:00.000Z"),
      },
    ]);
  });

  test("omits cwd from session/list when none is requested", async () => {
    const listSessions = vi.fn().mockResolvedValue({ sessions: [], nextCursor: null });
    const client = makeClient({ listSessions });

    await client.listImportableSessions({ limit: 20 });

    expect(listSessions).toHaveBeenCalledWith({});
  });

  test("stops at the requested session limit after a source-scoped page", async () => {
    const listSessions = vi.fn().mockResolvedValue({
      sessions: [
        { sessionId: "s1", cwd: "/Users/moonshot", title: null, updatedAt: null },
        { sessionId: "s2", cwd: "/Users/moonshot", title: null, updatedAt: null },
      ],
      nextCursor: "later",
    });
    const client = makeClient({ listSessions });

    await expect(
      client.listImportableSessions({ cwd: "/Users/moonshot", limit: 1 }),
    ).resolves.toHaveLength(1);
    expect(listSessions).toHaveBeenCalledTimes(1);
  });

  test("forwards cwd alongside the pagination cursor across pages", async () => {
    const listSessions = vi
      .fn()
      .mockResolvedValueOnce({
        sessions: [{ sessionId: "s1", cwd: "/Users/moonshot", title: null, updatedAt: null }],
        nextCursor: "cursor-2",
      })
      .mockResolvedValueOnce({
        sessions: [{ sessionId: "s2", cwd: "/Users/moonshot", title: null, updatedAt: null }],
        nextCursor: null,
      });

    const client = makeClient({ listSessions });
    await client.listImportableSessions({ cwd: "/Users/moonshot" });

    expect(listSessions).toHaveBeenNthCalledWith(1, { cwd: "/Users/moonshot" });
    expect(listSessions).toHaveBeenNthCalledWith(2, {
      cursor: "cursor-2",
      cwd: "/Users/moonshot",
    });
  });
});

describe("ACPAgentClient import listing deadlines", () => {
  type ListingPhase = "spawn" | "initialize" | "session/list";
  const phases: ListingPhase[] = ["initialize", "session/list"];

  function createBlockedListing(
    phase: ListingPhase,
    terminator = new FakeTerminator(),
    responseError?: RequestError,
  ) {
    const child = createProbeChildStub();
    const clientToAgent = new PassThrough();
    const agentToClient = new PassThrough();
    child.stdin = clientToAgent;
    child.stdout = agentToClient;
    child.stderr = new PassThrough();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const operations: string[] = [];
    const agentConnection = acpAgent()
      .onRequest(methods.agent.initialize, async () => {
        operations.push("initialize");
        if (phase === "initialize") {
          markStarted();
          await blocked;
          if (responseError) throw responseError;
        }
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { sessionCapabilities: { list: {} } },
        };
      })
      .onRequest(methods.agent.session.list, async () => {
        operations.push("session/list");
        if (phase === "session/list") {
          markStarted();
          await blocked;
          if (responseError) throw responseError;
        }
        return { sessions: [] };
      })
      .onRequest(methods.agent.session.new, async () => {
        throw new Error("Import listing must not create a session");
      })
      .onRequest(methods.agent.session.prompt, async () => {
        throw new Error("Import listing must not submit a prompt");
      })
      .onRequest(methods.agent.authenticate, async () => ({}))
      .onNotification(methods.agent.session.cancel, async () => {})
      .connect(ndJsonStream(Writable.toWeb(agentToClient), Readable.toWeb(clientToAgent)));
    const connection = acpClient()
      .onRequest(methods.client.session.requestPermission, async () => ({
        outcome: { outcome: "cancelled" },
      }))
      .onNotification(methods.client.session.update, async () => {})
      .connect(ndJsonStream(Writable.toWeb(clientToAgent), Readable.toWeb(agentToClient)));

    const processError = new Promise<never>((_resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => reject(new Error("Import probe exited during cleanup")));
    });

    class ListingClient extends ACPAgentClient {
      protected override async spawnTransport() {
        if (phase === "spawn") {
          operations.push("spawn");
          markStarted();
          await blocked;
        }
        return {
          child,
          connection,
          stderrChunks: [],
          spawnReady: Promise.resolve(),
          processError,
        };
      }
    }

    const client = new ListingClient({
      provider: "test-acp",
      logger: createTestLogger(),
      defaultCommand: ["test-acp"],
      defaultModes: [],
      terminateProcess: async (target, options) => {
        const result = await terminator.terminate(target, options);
        child.emit("close", 0, null);
        return result;
      },
    });
    return { client, child, agentConnection, terminator, started, release, operations };
  }

  function listSessionsThroughManager(client: ACPAgentClient) {
    return new AgentManager({
      clients: { [client.provider]: client },
      logger: createTestLogger(),
    }).listImportableSessions({ limit: 1 });
  }

  test.runIf(process.platform !== "win32")(
    "reclaims the stalled listing provider after its launcher exits",
    async () => {
      const fixtureDir = await mkdtemp(path.join(tmpdir(), "paseo-acp-listing-"));
      const fixturePath = path.join(fixtureDir, "launcher.cjs");
      const readyPath = path.join(fixtureDir, "listing-ready");
      const pidsPath = path.join(fixtureDir, "pids.json");
      await writeFile(
        fixturePath,
        `
          const { spawn } = require("node:child_process");
          const { writeFileSync } = require("node:fs");
          const { createInterface } = require("node:readline");
          if (process.argv[4] === "provider") {
            process.on("SIGTERM", () => {});
            createInterface({ input: process.stdin }).on("line", (line) => {
              const { id, method } = JSON.parse(line);
              if (method === "initialize") {
                console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {
                  protocolVersion: ${PROTOCOL_VERSION},
                  agentCapabilities: { sessionCapabilities: { list: {} } },
                }}));
              }
              if (method === "session/list") {
                writeFileSync(process.argv[2], "ready");
                setInterval(() => {}, 1000);
              }
            });
          } else {
            const child = spawn(process.execPath, [...process.argv.slice(1), "provider"], {
              stdio: "inherit",
            });
            writeFileSync(process.argv[3], JSON.stringify({
              launcher: process.pid, provider: child.pid,
            }));
          }
        `,
      );

      const client = new ACPAgentClient({
        provider: "test-acp",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, fixturePath, readyPath, pidsPath],
        defaultModes: [],
      });
      const isRunning = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          return false;
        }
      };

      const readPids = async (): Promise<{ launcher: number; provider: number }> =>
        JSON.parse(await readFile(pidsPath, "utf8"));
      vi.useFakeTimers({ now: 0, toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
      let responseReceived = false;
      const listing = listSessionsThroughManager(client).then((response) => {
        responseReceived = true;
        return response;
      });

      try {
        await vi.waitFor(() => readFile(readyPath, "utf8"), { timeout: 3000 });
        const { launcher, provider } = await readPids();
        expect(isRunning(launcher)).toBe(true);
        expect(isRunning(provider)).toBe(true);

        // waitFor advances the fake clock while starting the real processes.
        await vi.advanceTimersByTimeAsync(89_999 - Date.now());
        expect(responseReceived).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(listing).resolves.toEqual({
          sessions: [],
          providerErrors: [
            {
              provider: "test-acp",
              message:
                "Timed out listing importable sessions for provider 'test-acp' after 90000ms",
            },
          ],
        });
        await vi.waitFor(() => expect(isRunning(launcher)).toBe(false));
        await vi.waitFor(
          () => expect(isRunning(provider), "provider outlived launcher cleanup").toBe(false),
          { timeout: 3500 },
        );
      } finally {
        vi.useRealTimers();
        const pids = await readPids().catch(() => ({}));
        for (const pid of Object.values(pids)) {
          if (isRunning(pid)) process.kill(pid, "SIGKILL");
        }
        await rm(fixtureDir, { recursive: true, force: true });
      }
    },
    10_000,
  );

  test("accepts a listing that finishes within the daemon's provider deadline", async () => {
    vi.useFakeTimers();
    const probe = createBlockedListing("session/list");
    const listing = listSessionsThroughManager(probe.client);

    try {
      await probe.started;
      await vi.advanceTimersByTimeAsync(88_000);
      probe.release();

      await expect(listing).resolves.toEqual({ sessions: [], providerErrors: [] });
      expect(probe.terminator.terminated).toEqual([probe.child]);
    } finally {
      probe.release();
      await listing;
      vi.useRealTimers();
    }
  });

  test.each<{ phase: ListingPhase; errorMessage?: string }>([
    { phase: "session/list" },
    { phase: "session/list", errorMessage: "Provider rejected listing" },
    { phase: "initialize", errorMessage: "Sign in to the provider and retry" },
  ])(
    "returns a timely $phase outcome while its probe is still shutting down ($errorMessage)",
    async ({ phase, errorMessage }) => {
      vi.useFakeTimers();
      const terminator = new FakeTerminator("deferred");
      const responseError = errorMessage ? new RequestError(-32001, errorMessage) : undefined;
      const probe = createBlockedListing(phase, terminator, responseError);
      const providerErrors = errorMessage
        ? [{ provider: "test-acp", message: expect.stringContaining(errorMessage) }]
        : [];
      const listing = listSessionsThroughManager(probe.client);

      try {
        await probe.started;
        await vi.advanceTimersByTimeAsync(88_000);
        probe.release();
        await vi.advanceTimersByTimeAsync(2_000);

        expect(terminator.terminated.map((child) => child.pid)).toEqual([probe.child.pid]);
        expect(probe.child.stdout.destroyed).toBe(false);
        await expect(listing).resolves.toEqual({ sessions: [], providerErrors });
        terminator.releaseAll();
        await vi.advanceTimersByTimeAsync(0);
        expect(probe.child.stdout.destroyed).toBe(true);
      } finally {
        probe.release();
        terminator.releaseAll();
        await listing;
        await vi.advanceTimersByTimeAsync(0);
        vi.useRealTimers();
      }
    },
  );

  test.each(phases)("cleans up when import listing stalls in %s", async (phase) => {
    vi.useFakeTimers();
    const probe = createBlockedListing(phase);
    const listing = listSessionsThroughManager(probe.client);

    try {
      await probe.started;
      await vi.advanceTimersByTimeAsync(89_999);
      expect(probe.terminator.terminated).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      await expect(listing).resolves.toEqual({
        sessions: [],
        providerErrors: [
          {
            provider: "test-acp",
            message: "Timed out listing importable sessions for provider 'test-acp' after 90000ms",
          },
        ],
      });
      expect(probe.terminator.terminated).toEqual([probe.child]);
      expect(probe.child.stdin.destroyed).toBe(true);
      expect(probe.child.stdout.destroyed).toBe(true);
      expect(probe.child.stderr.destroyed).toBe(true);
    } finally {
      probe.release();
      await listing;
      vi.useRealTimers();
    }
  });

  test.each(phases)("cleans up when import listing is aborted in %s", async (phase) => {
    vi.useFakeTimers();
    const probe = createBlockedListing(phase);
    const abort = new AbortController();
    const reason = new Error("Import listing cancelled");
    const options = { limit: 1, signal: abort.signal };
    const errors: unknown[] = [];
    const listing = probe.client.listImportableSessions(options).catch((error: unknown) => {
      errors.push(error);
      return [];
    });

    try {
      await probe.started;
      abort.abort(reason);
      await vi.advanceTimersByTimeAsync(0);

      expect(errors).toEqual([reason]);
      expect(probe.terminator.terminated).toEqual([probe.child]);
      expect(probe.child.stdin.destroyed).toBe(true);
      expect(probe.child.stdout.destroyed).toBe(true);
      expect(probe.child.stderr.destroyed).toBe(true);

      probe.release();
      await listing;
      expect(probe.operations).toEqual(
        phase === "initialize" ? ["initialize"] : ["initialize", "session/list"],
      );
      expect(probe.terminator.terminated).toEqual([probe.child]);
    } finally {
      probe.release();
      await listing;
      vi.useRealTimers();
    }
  });

  test("closes an import probe that finishes spawning after cancellation", async () => {
    const probe = createBlockedListing("spawn");
    const abort = new AbortController();
    const reason = new Error("Import listing cancelled before spawn completed");
    const options = { limit: 1, signal: abort.signal };
    const errors: unknown[] = [];
    const unhandledRejections: unknown[] = [];
    function recordUnhandledRejection(error: unknown): void {
      unhandledRejections.push(error);
    }
    process.on("unhandledRejection", recordUnhandledRejection);
    const listing = probe.client.listImportableSessions(options).catch((error: unknown) => {
      errors.push(error);
      return [];
    });

    try {
      await probe.started;
      abort.abort(reason);
      await listing;
      expect(errors).toEqual([reason]);
      expect(probe.terminator.terminated).toEqual([]);

      probe.release();
      // Node reports unhandled rejections after the cleanup microtasks settle.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(probe.terminator.terminated).toEqual([probe.child]);
      expect(probe.child.stdin.destroyed).toBe(true);
      expect(probe.child.stdout.destroyed).toBe(true);
      expect(probe.child.stderr.destroyed).toBe(true);
      expect(probe.operations).toEqual(["spawn"]);
      expect(errors).toEqual([reason]);
      expect(unhandledRejections).toEqual([]);
    } finally {
      probe.release();
      await listing;
      await new Promise<void>((resolve) => setImmediate(resolve));
      process.removeListener("unhandledRejection", recordUnhandledRejection);
    }
  });

  test("preserves process failures during import probe initialization", async () => {
    vi.useFakeTimers();
    const probe = createBlockedListing("initialize");
    const failure = new Error("Import probe failed during initialize");
    const errors: unknown[] = [];
    const listing = probe.client.listImportableSessions({ limit: 1 }).catch((error: unknown) => {
      errors.push(error);
      return [];
    });

    try {
      await probe.started;
      probe.child.emit("error", failure);
      await vi.advanceTimersByTimeAsync(0);

      expect(errors).toEqual([
        expect.objectContaining({ message: "Import probe failed during initialize" }),
      ]);
      expect(probe.operations).toEqual(["initialize"]);
      expect(probe.terminator.terminated).toEqual([probe.child]);
      expect(probe.child.stdin.destroyed).toBe(true);
      expect(probe.child.stdout.destroyed).toBe(true);
      expect(probe.child.stderr.destroyed).toBe(true);
    } finally {
      probe.release();
      await listing;
      vi.useRealTimers();
    }
  });

  test("waits for owned import probe cleanup before rejecting cancellation", async () => {
    vi.useFakeTimers();
    const terminator = new FakeTerminator("deferred");
    const probe = createBlockedListing("session/list", terminator);
    const abort = new AbortController();
    const reason = new Error("Import listing cancelled during session/list");
    const options = { limit: 1, signal: abort.signal };
    const errors: unknown[] = [];
    const listing = probe.client.listImportableSessions(options).catch((error: unknown) => {
      errors.push(error);
      return [];
    });

    try {
      await probe.started;
      abort.abort(reason);
      await vi.advanceTimersByTimeAsync(0);
      expect(terminator.terminated).toEqual([probe.child]);
      expect(errors).toEqual([]);

      terminator.releaseAll();
      await listing;
      expect(errors).toEqual([reason]);
      expect(probe.child.stdin.destroyed).toBe(true);
      expect(probe.child.stdout.destroyed).toBe(true);
      expect(probe.child.stderr.destroyed).toBe(true);
    } finally {
      probe.release();
      await vi.advanceTimersByTimeAsync(0);
      terminator.releaseAll();
      await listing;
      vi.useRealTimers();
    }
  });
});

describe("ACP providers advertise session listing", () => {
  // The daemon's agent-manager only queries providers whose
  // capabilities.supportsSessionListing is true. Without it, ACP providers
  // (Kimi and other custom ACP agents, Copilot) are skipped and import shows
  // nothing even though listImportableSessions is implemented.
  test("generic ACP clients (e.g. Kimi) report supportsSessionListing", () => {
    const client = new GenericACPAgentClient({
      logger: createTestLogger(),
      command: ["kimi", "acp"],
    });
    expect(client.capabilities.supportsSessionListing).toBe(true);
  });

  test("Copilot ACP client reports supportsSessionListing", () => {
    const client = new CopilotACPAgentClient({ logger: createTestLogger() });
    expect(client.capabilities.supportsSessionListing).toBe(true);
  });
});

describe("ACPAgentSession slash commands", () => {
  test("returns immediately for ACP sessions that do not wait for async command discovery", async () => {
    const session = new ACPAgentSession(
      {
        provider: "claude-acp",
        cwd: "/tmp/paseo-acp-test",
      },
      {
        provider: "claude-acp",
        logger: createTestLogger(),
        defaultCommand: ["claude", "--acp"],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        waitForInitialCommands: false,
      },
    );

    await expect(session.listCommands()).resolves.toEqual([]);
  });

  test("waits for async available_commands_update when enabled", async () => {
    const session = new ACPAgentSession(
      {
        provider: "claude-acp",
        cwd: "/tmp/paseo-acp-test",
      },
      {
        provider: "claude-acp",
        logger: createTestLogger(),
        defaultCommand: ["claude", "--acp"],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        waitForInitialCommands: true,
        initialCommandsWaitTimeoutMs: 1500,
      },
    );

    const listCommandsPromise = session.listCommands();

    await asInternals<ACPSessionInternals>(session).translateSessionUpdate({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        {
          name: "research_codebase",
          description: "Search the workspace for relevant files",
        },
        {
          name: "create_plan",
          description: "Draft a plan for the requested work",
        },
      ],
    });

    expect(await listCommandsPromise).toEqual([
      {
        name: "research_codebase",
        description: "Search the workspace for relevant files",
        argumentHint: "",
        kind: "command",
      },
      {
        name: "create_plan",
        description: "Draft a plan for the requested work",
        argumentHint: "",
        kind: "command",
      },
    ]);

    expect(await session.listCommands()).toEqual([
      {
        name: "research_codebase",
        description: "Search the workspace for relevant files",
        argumentHint: "",
        kind: "command",
      },
      {
        name: "create_plan",
        description: "Draft a plan for the requested work",
        argumentHint: "",
        kind: "command",
      },
    ]);
  });

  test("lists late command batches through the public ACP client", async () => {
    const artifacts = path.resolve(".artifacts");
    await mkdir(artifacts, { recursive: true });
    const directory = await mkdtemp(path.join(artifacts, "acp-command-inventory-"));
    const script = path.join(directory, "agent.mjs");
    await writeFile(
      script,
      `
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const help = { name: "help", description: "Show available commands" };
const skill = { name: "xlsx", description: "Work with spreadsheets", input: { hint: "[instructions]" } };
const publish = (commands) => send({
  jsonrpc: "2.0", method: "session/update", params: {
    sessionId: "inventory-session", update: {
      sessionUpdate: "available_commands_update", availableCommands: commands,
    },
  },
});
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (request.method === "session/new") {
    // The first batch is already cached when createSession returns.
    publish([help]);
    send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "inventory-session" } });
    setTimeout(() => publish([help]), 100);
    setTimeout(() => publish([help, skill]), 350);
  } else if (request.id !== undefined) {
    send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } });
  }
});
`,
    );
    const client = new GenericACPAgentClient({
      logger: createTestLogger(),
      command: [process.execPath, script],
    });
    try {
      const session = await client.createSession({ provider: "acp", cwd: directory });
      try {
        const commands = await session.listCommands!();
        expect(commands).toEqual([
          {
            name: "help",
            description: "Show available commands",
            argumentHint: "",
            kind: "command",
          },
          {
            name: "xlsx",
            description: "Work with spreadsheets",
            argumentHint: "[instructions]",
            kind: "command",
          },
        ]);
        expect(await session.listCommands!()).toEqual(commands);
      } finally {
        await session.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("ACPAgentSession", () => {
  test.each([
    {
      name: "daemon instructions",
      prompts: { daemonAppendSystemPrompt: "Always answer in haiku." },
      expectedFields: [["daemon.appendSystemPrompt"]],
    },
    {
      name: "per-agent instructions",
      prompts: { systemPrompt: "  private-system-sentinel  " },
      expectedFields: [["systemPrompt"]],
    },
    {
      name: "both instruction fields",
      prompts: {
        systemPrompt: "  private-system-sentinel  ",
        daemonAppendSystemPrompt: "\nAlways answer in haiku.\nprivate-multiline-sentinel\n",
      },
      expectedFields: [["systemPrompt", "daemon.appendSystemPrompt"]],
    },
    {
      name: "blank per-agent instructions",
      prompts: { systemPrompt: " \n ", daemonAppendSystemPrompt: "Always answer in haiku." },
      expectedFields: [["daemon.appendSystemPrompt"]],
    },
    {
      name: "blank daemon instructions",
      prompts: { systemPrompt: "private-system-sentinel", daemonAppendSystemPrompt: "" },
      expectedFields: [["systemPrompt"]],
    },
    {
      name: "undefined instructions",
      prompts: {},
      expectedFields: [],
    },
    {
      name: "empty instructions",
      prompts: { systemPrompt: "", daemonAppendSystemPrompt: "" },
      expectedFields: [],
    },
    {
      name: "whitespace-only instructions",
      prompts: { systemPrompt: " \t ", daemonAppendSystemPrompt: "\n \t" },
      expectedFields: [],
    },
    {
      name: "interactive resume",
      prompts: {
        systemPrompt: "private-system-sentinel",
        daemonAppendSystemPrompt: "Always answer in haiku.",
      },
      resumePurpose: "interactive" as const,
      expectedFields: [["systemPrompt", "daemon.appendSystemPrompt"]],
    },
    {
      name: "history-only resume",
      prompts: {
        systemPrompt: "private-system-sentinel",
        daemonAppendSystemPrompt: "Always answer in haiku.",
      },
      resumePurpose: "history" as const,
      expectedFields: [],
    },
  ])(
    "reports unsupported system instructions: $name",
    ({ prompts, resumePurpose, expectedFields }) => {
      const records: Record<string, unknown>[] = [];
      const logger = pino(
        { level: "warn" },
        {
          write(record) {
            records.push(JSON.parse(record));
          },
        },
      );

      const session = new ACPAgentSession(
        {
          provider: "custom-acp",
          cwd: "/tmp/paseo-acp-test",
          ...prompts,
          title: "private-config-sentinel",
        },
        {
          provider: "custom-acp",
          logger,
          defaultCommand: ["custom-acp"],
          defaultModes: [],
          capabilities: {
            supportsStreaming: true,
            supportsSessionPersistence: true,
            supportsDynamicModes: true,
            supportsMcpServers: true,
            supportsReasoningStream: true,
            supportsToolInvocations: true,
          },
          launchEnv: { API_KEY: "private-env-sentinel" },
          ...(resumePurpose
            ? {
                resumePurpose,
                handle: { provider: "custom-acp", sessionId: "existing-session" },
              }
            : {}),
        },
      );

      expect(session.provider).toBe("custom-acp");
      expect(records).toEqual(
        expectedFields.map((unsupportedFields) =>
          expect.objectContaining({
            level: 40,
            provider: "custom-acp",
            unsupportedFields,
            msg: expect.stringContaining("cannot apply system instructions"),
          }),
        ),
      );
      const output = JSON.stringify(records);
      expect(output).not.toContain("Always answer in haiku.");
      expect(output).not.toContain("private-system-sentinel");
      expect(output).not.toContain("private-multiline-sentinel");
      expect(output).not.toContain("private-config-sentinel");
      expect(output).not.toContain("private-env-sentinel");
    },
  );

  test("hides provider-marked prompts while preserving adjacent user messages", async () => {
    const session = createSession();
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    for (const update of [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "First" } },
      {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "hidden" },
        _meta: { hideFromScrollback: true, syntheticPrompt: true },
      },
      {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "Last" },
        _meta: { hideFromScrollback: false },
      },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Response" } },
    ] as SessionUpdate[]) {
      await session.sessionUpdate({ sessionId: "session-1", update });
    }
    expect(
      events.filter((event) => event.type === "timeline" && event.item.type === "user_message"),
    ).toEqual([
      expect.objectContaining({ item: { type: "user_message", text: "First" } }),
      expect.objectContaining({ item: { type: "user_message", text: "Last" } }),
    ]);
  });

  test("drops MCP servers from ACP requests when the provider does not support MCP", () => {
    const session = new ACPAgentSession(
      {
        provider: "no-mcp-acp",
        cwd: "/tmp/paseo-acp-test",
        mcpServers: {
          paseo: {
            type: "http",
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          },
        },
      },
      {
        provider: "no-mcp-acp",
        logger: createTestLogger(),
        defaultCommand: ["no-mcp-acp", "serve"],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: false,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
      },
    );

    expect(asInternals<ACPSessionInternals>(session).acpMcpServers()).toEqual([]);
  });

  test("gates HTTP MCP servers and supportsHttpMcpServers on agentCapabilities.mcpCapabilities.http without breaking stdio MCP", async () => {
    const newSession = vi.fn().mockResolvedValue({
      sessionId: "acp-http-cap-session",
      modes: null,
      models: null,
      configOptions: [],
    });

    class CapabilityTestSession extends ACPAgentSession {
      constructor(
        private readonly httpCap: boolean | undefined,
        config: AgentSessionConfig,
      ) {
        super(config, {
          provider: "test-acp",
          logger: createTestLogger(),
          defaultCommand: ["test-acp", "serve"],
          defaultModes: [],
          capabilities: {
            supportsStreaming: true,
            supportsSessionPersistence: true,
            supportsDynamicModes: true,
            supportsMcpServers: true,
            supportsReasoningStream: true,
            supportsToolInvocations: true,
          },
        });
      }

      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: createProbeChildStub(),
          connection: fakeACPConnection({
            newSession,
          }) as unknown as ClientConnection,
          initialize: {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities:
              this.httpCap === undefined ? {} : { mcpCapabilities: { http: this.httpCap } },
          },
        };
      }
    }

    const mcpServers: AgentSessionConfig["mcpServers"] = {
      paseo: {
        type: "http",
        url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
      },
      local: { type: "stdio", command: "node", args: ["mcp.js"] },
    };

    const unsupported = new CapabilityTestSession(false, {
      provider: "test-acp",
      cwd: "/tmp/paseo-acp-test",
      mcpServers,
    });
    await unsupported.initializeNewSession();

    expect(unsupported.capabilities.supportsMcpServers).toBe(true);
    expect(unsupported.capabilities.supportsHttpMcpServers).toBe(false);
    expect(newSession).toHaveBeenLastCalledWith({
      cwd: "/tmp/paseo-acp-test",
      mcpServers: [{ name: "local", command: "node", args: ["mcp.js"], env: [] }],
    });

    const supported = new CapabilityTestSession(true, {
      provider: "test-acp",
      cwd: "/tmp/paseo-acp-test",
      mcpServers,
    });
    await supported.initializeNewSession();

    expect(supported.capabilities.supportsMcpServers).toBe(true);
    expect(supported.capabilities.supportsHttpMcpServers).toBe(true);
    expect(newSession).toHaveBeenLastCalledWith({
      cwd: "/tmp/paseo-acp-test",
      mcpServers: [
        {
          type: "http",
          name: "paseo",
          url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          headers: [],
        },
        { name: "local", command: "node", args: ["mcp.js"], env: [] },
      ],
    });
  });

  test("summarizes JSON-RPC error details without stringifying objects", () => {
    const summary = summarizeACPRequestError(
      new RequestError(-32603, "Internal error", {
        details: "Droid process exited unexpectedly (exit code 1)",
      }),
    );

    expect(summary).toMatchObject({
      message: "Internal error: Droid process exited unexpectedly (exit code 1)",
      code: "-32603",
    });
    expect(summary.message).not.toContain("[object Object]");
    expect(summary.diagnostic).toContain("Droid process exited unexpectedly");
  });

  test("accepts ACP extension notifications without failing the JSON-RPC connection", async () => {
    const logger = createTestLogger();
    const trace = vi.spyOn(logger, "trace");
    const session = createSessionWithConfig({ provider: "kiro" }, logger);

    await expect(
      session.extNotification("_kiro.dev/session/initialized", {
        sessionId: "session-1",
      }),
    ).resolves.toBeUndefined();
    expect(trace).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "kiro",
        method: "_kiro.dev/session/initialized",
        sessionId: "session-1",
      }),
      "provider.acp.extension_notification",
    );
  });

  test("maps the Kiro _kiro.dev/commands/available notification into slash commands and skills", async () => {
    const session = createKiroSession({
      waitForInitialCommands: true,
      initialCommandsWaitTimeoutMs: 1500,
    });
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";

    const listCommandsPromise = session.listCommands();

    await session.extNotification("_kiro.dev/commands/available", {
      sessionId: "session-1",
      commands: [
        {
          name: "/agent",
          description: "Select or list available agents",
          meta: { inputType: "selection", hint: "swap <name>" },
        },
      ],
      prompts: [
        {
          name: "agent-sync-doctor",
          description: "Hand off Claude or Codex state across Macs",
          arguments: [],
          serverName: "skill:config",
        },
      ],
      // Tools are not slash commands and must be ignored.
      tools: [{ name: "code", description: "Code intelligence", source: "built-in" }],
    });

    expect(await listCommandsPromise).toEqual([
      {
        name: "agent",
        description: "Select or list available agents",
        argumentHint: "swap <name>",
        kind: "command",
      },
      {
        name: "agent-sync-doctor",
        description: "Hand off Claude or Codex state across Macs",
        argumentHint: "",
        kind: "skill",
      },
    ]);
  });

  test("ignores Kiro _kiro.dev/commands/available for a different session", async () => {
    const session = createKiroSession();
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";

    await session.extNotification("_kiro.dev/commands/available", {
      sessionId: "other-session",
      commands: [{ name: "/agent", description: "Select or list available agents" }],
      prompts: [],
    });

    expect(await session.listCommands()).toEqual([]);
  });

  test("settles listCommands() immediately on an empty Kiro commands batch", async () => {
    // A long timeout means a resolution can only come from settleCommandsReady()
    // firing — not from the wait timer — so this test would hang if the empty
    // batch failed to unblock listCommands() (the P1 regression).
    const session = createKiroSession({
      waitForInitialCommands: true,
      initialCommandsWaitTimeoutMs: 60_000,
    });
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";

    const listCommandsPromise = session.listCommands();

    await session.extNotification("_kiro.dev/commands/available", {
      sessionId: "session-1",
      commands: [],
      prompts: [],
    });

    expect(await listCommandsPromise).toEqual([]);
  });

  test("emits assistant and reasoning chunks as deltas while user chunks stay accumulated", async () => {
    const session = createSession();
    const events: Array<{
      type: string;
      item?: { type: string; text?: string; messageId?: string };
    }> = [];
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";

    session.subscribe((event) => {
      events.push(
        event as { type: string; item?: { type: string; text?: string; messageId?: string } },
      );
    });

    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "assistant-1",
        content: { type: "text", text: "Hey!" },
      } as SessionUpdate,
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "assistant-1",
        content: { type: "text", text: " How are you?" },
      } as SessionUpdate,
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_thought_chunk",
        messageId: "thought-1",
        content: { type: "text", text: "Thinking" },
      } as SessionUpdate,
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_thought_chunk",
        messageId: "thought-1",
        content: { type: "text", text: " more" },
      } as SessionUpdate,
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: "user-1",
        content: { type: "text", text: "hel" },
      } as SessionUpdate,
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: "user-1",
        content: { type: "text", text: "lo" },
      } as SessionUpdate,
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "assistant-2",
        content: { type: "text", text: "" },
      } as SessionUpdate,
    });

    const timeline = events
      .filter((event) => event.type === "timeline")
      .map((event) => event.item)
      .filter(Boolean);

    expect(timeline).toEqual([
      { type: "assistant_message", text: "Hey!", messageId: "assistant-1" },
      { type: "assistant_message", text: " How are you?", messageId: "assistant-1" },
      { type: "reasoning", text: "Thinking" },
      { type: "reasoning", text: " more" },
      { type: "user_message", text: "hello", messageId: "user-1" },
    ]);
  });

  test("assigns one fallback ID per contiguous assistant message", async () => {
    const session = createSession();
    const assistantMessages: Array<{ text: string; messageId?: string }> = [];
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";

    session.subscribe((event) => {
      if (event.type === "timeline" && event.item.type === "assistant_message") {
        assistantMessages.push(event.item);
      }
    });

    for (const text of ["First", " message"]) {
      await session.sessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        } as SessionUpdate,
      });
    }
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Next response" },
      } as SessionUpdate,
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Second message" },
      } as SessionUpdate,
    });

    expect(assistantMessages).toHaveLength(3);
    expect(assistantMessages[0].messageId).toEqual(expect.any(String));
    expect(assistantMessages[1].messageId).toBe(assistantMessages[0].messageId);
    expect(assistantMessages[2].messageId).toEqual(expect.any(String));
    expect(assistantMessages[2].messageId).not.toBe(assistantMessages[0].messageId);
  });

  test("keeps ACP configuration notifications outside the turn lifecycle", async () => {
    const session = createSession();
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";

    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => {
      events.push(event);
    });

    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          selectConfigOption("mode", ["plan", "yolo"], "yolo"),
          selectConfigOption("model", ["kimi-code/kimi-for-coding"]),
          selectConfigOption("thought_level", ["off", "on"], "on"),
        ],
      } as SessionUpdate,
    });

    expect(events.map((event) => event.type)).toEqual([
      "thread_started",
      "mode_changed",
      "model_changed",
      "thinking_option_changed",
    ]);
  });

  test("forwards out-of-prompt ACP content without inventing a turn", async () => {
    const session = createSession();
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";

    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => {
      events.push(event);
    });

    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "unscoped-message",
        content: { type: "text", text: "Unscoped ACP update" },
      } as SessionUpdate,
    });

    expect(events).toEqual([
      {
        type: "thread_started",
        provider: "claude-acp",
        sessionId: "session-1",
      },
      {
        type: "timeline",
        provider: "claude-acp",
        item: {
          type: "assistant_message",
          text: "Unscoped ACP update",
          messageId: "unscoped-message",
        },
      },
    ]);
  });

  test("startTurn returns before the ACP prompt settles and completes later via subscribers", async () => {
    const session = createSession();
    const events: Array<{ type: string; turnId?: string }> = [];
    let resolvePrompt!: (value: PromptResponse) => void;
    const prompt = vi.fn(
      () =>
        new Promise((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    asInternals<ACPSessionInternals>(session).connection = openPromptConnection(prompt);

    session.subscribe((event) => {
      events.push(event as { type: string; turnId?: string });
    });

    const { turnId } = await session.startTurn("hello");

    expect(prompt).toHaveBeenCalledOnce();
    expect(events.find((event) => event.type === "turn_started")).toMatchObject({
      type: "turn_started",
      turnId,
    });
    expect(asInternals<ACPSessionInternals>(session).activeForegroundTurnId).toBe(turnId);

    resolvePrompt({ stopReason: "end_turn", usage: { outputTokens: 3 } });
    await Promise.resolve();
    await Promise.resolve();

    expect(events.find((event) => event.type === "turn_completed")).toMatchObject({
      type: "turn_completed",
      turnId,
    });
    expect(asInternals<ACPSessionInternals>(session).activeForegroundTurnId).toBeNull();
  });

  test("startTurn emits the submitted user message even when ACP does not echo it", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    let resolvePrompt!: (value: PromptResponse) => void;
    const prompt = vi.fn(
      () =>
        new Promise<PromptResponse>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    asInternals<ACPSessionInternals>(session).connection = openPromptConnection(prompt);

    session.subscribe((event) => {
      events.push(event);
    });

    const { turnId } = await session.startTurn("hello", {
      clientMessageId: "msg-client-1",
    });

    expect(prompt).toHaveBeenCalledWith({
      sessionId: "session-1",
      messageId: "msg-client-1",
      prompt: [{ type: "text", text: "hello" }],
    });
    expect(
      events
        .filter(
          (event) =>
            event.type === "turn_started" ||
            (event.type === "timeline" && event.item.type === "user_message"),
        )
        .map((event) => event.type),
    ).toEqual(["turn_started", "timeline"]);
    expect(
      events.filter((event) => event.type === "timeline" && event.item.type === "user_message"),
    ).toEqual([
      {
        type: "timeline",
        provider: "claude-acp",
        turnId,
        item: {
          type: "user_message",
          text: "hello",
          messageId: "msg-client-1",
          clientMessageId: "msg-client-1",
        },
      },
    ]);

    resolvePrompt({ stopReason: "end_turn" });
  });

  test("startTurn dedupes ACP user echo chunks for the submitted message", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    const prompt = vi.fn(() => new Promise<PromptResponse>(() => {}));

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    asInternals<ACPSessionInternals>(session).connection = openPromptConnection(prompt);

    session.subscribe((event) => {
      events.push(event);
    });

    await session.startTurn("hello", { clientMessageId: "msg-client-1" });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: "msg-client-1",
        content: { type: "text", text: "hello" },
      } as SessionUpdate,
    });

    expect(
      events.filter((event) => event.type === "timeline" && event.item.type === "user_message"),
    ).toHaveLength(1);
  });

  test("startTurn dedupes ACP user echo chunks without message ids for the submitted message", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    const prompt = vi.fn(() => new Promise<PromptResponse>(() => {}));

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    asInternals<ACPSessionInternals>(session).connection = openPromptConnection(prompt);

    session.subscribe((event) => {
      events.push(event);
    });

    await session.startTurn("hello", { clientMessageId: "msg-client-1" });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "hello" },
      } as SessionUpdate,
    });

    expect(
      events.filter((event) => event.type === "timeline" && event.item.type === "user_message"),
    ).toEqual([
      {
        type: "timeline",
        provider: "claude-acp",
        item: {
          type: "user_message",
          text: "hello",
          messageId: "msg-client-1",
          clientMessageId: "msg-client-1",
        },
        turnId: expect.any(String),
      },
    ]);
  });

  test("startTurn dedupes ACP user echo chunks without message ids across turns", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    let resolvePrompt!: (value: PromptResponse) => void;
    const prompt = vi.fn(
      () =>
        new Promise<PromptResponse>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    asInternals<ACPSessionInternals>(session).connection = openPromptConnection(prompt);

    session.subscribe((event) => {
      events.push(event);
    });

    await session.startTurn("first", { clientMessageId: "msg-client-1" });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "first" },
      } as SessionUpdate,
    });
    resolvePrompt({ stopReason: "end_turn" });
    await Promise.resolve();
    await Promise.resolve();

    await session.startTurn("second", { clientMessageId: "msg-client-2" });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "second" },
      } as SessionUpdate,
    });

    expect(
      events.filter((event) => event.type === "timeline" && event.item.type === "user_message"),
    ).toEqual([
      {
        type: "timeline",
        provider: "claude-acp",
        item: {
          type: "user_message",
          text: "first",
          messageId: "msg-client-1",
          clientMessageId: "msg-client-1",
        },
        turnId: expect.any(String),
      },
      {
        type: "timeline",
        provider: "claude-acp",
        item: {
          type: "user_message",
          text: "second",
          messageId: "msg-client-2",
          clientMessageId: "msg-client-2",
        },
        turnId: expect.any(String),
      },
    ]);
  });

  test("startTurn dedupes ACP user echo chunks with provider-owned ids for the submitted message", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    const prompt = vi.fn(() => new Promise<PromptResponse>(() => {}));

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    asInternals<ACPSessionInternals>(session).connection = openPromptConnection(prompt);

    session.subscribe((event) => {
      events.push(event);
    });

    await session.startTurn("hello", { clientMessageId: "msg-client-1" });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: "msg-provider-1",
        content: { type: "text", text: "hello" },
      } as SessionUpdate,
    });

    expect(
      events.filter((event) => event.type === "timeline" && event.item.type === "user_message"),
    ).toEqual([
      {
        type: "timeline",
        provider: "claude-acp",
        item: {
          type: "user_message",
          text: "hello",
          messageId: "msg-client-1",
          clientMessageId: "msg-client-1",
        },
        turnId: expect.any(String),
      },
    ]);
  });

  test("startTurn dedupes a provider-owned user echo streamed as text and image chunks", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    const prompt = vi.fn(() => new Promise<PromptResponse>(() => {}));

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    asInternals<ACPSessionInternals>(session).connection = openPromptConnection(prompt);

    session.subscribe((event) => {
      events.push(event);
    });

    await session.startTurn(
      [
        { type: "text", text: "hey" },
        { type: "image", data: "AA==", mimeType: "image/png" },
      ],
      { clientMessageId: "msg-client-1" },
    );
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: "msg-provider-1",
        content: { type: "text", text: "hey" },
      } as SessionUpdate,
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        messageId: "msg-provider-1",
        content: { type: "image", data: "AA==", mimeType: "image/png" },
      } as SessionUpdate,
    });

    expect(
      events.filter((event) => event.type === "timeline" && event.item.type === "user_message"),
    ).toEqual([
      {
        type: "timeline",
        provider: session.provider,
        item: {
          type: "user_message",
          text: "hey",
          messageId: "msg-client-1",
          clientMessageId: "msg-client-1",
        },
        turnId: expect.any(String),
      },
    ]);
  });

  test("startTurn keeps an image-only provider echo when no canonical user message was emitted", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    const prompt = vi.fn(() => new Promise<PromptResponse>(() => {}));

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    asInternals<ACPSessionInternals>(session).connection = openPromptConnection(prompt);

    session.subscribe((event) => {
      events.push(event);
    });

    await session.startTurn([{ type: "image", data: "AA==", mimeType: "image/png" }], {
      clientMessageId: "msg-client-1",
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "image", data: "AA==", mimeType: "image/png" },
      } as SessionUpdate,
    });
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "assistant-1",
        content: { type: "text", text: "I see it" },
      } as SessionUpdate,
    });

    expect(
      events.filter((event) => event.type === "timeline" && event.item.type === "user_message"),
    ).toEqual([
      {
        type: "timeline",
        provider: session.provider,
        item: { type: "user_message", text: "[image]" },
        turnId: expect.any(String),
      },
    ]);
  });

  test("startTurn converts background prompt rejections into turn_failed events", async () => {
    const session = createSession();
    const events: Array<{ type: string; turnId?: string; error?: string }> = [];
    let rejectPrompt!: (error: Error) => void;
    const prompt = vi.fn(
      () =>
        new Promise((_, reject) => {
          rejectPrompt = reject;
        }),
    );

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    asInternals<ACPSessionInternals>(session).connection = openPromptConnection(prompt);

    session.subscribe((event) => {
      events.push(event as { type: string; turnId?: string; error?: string });
    });

    const { turnId } = await session.startTurn("hello");

    rejectPrompt(new Error("prompt failed"));
    await Promise.resolve();
    await Promise.resolve();

    const turnFailedEvent = events.find((event) => event.type === "turn_failed");
    expect(turnFailedEvent).toMatchObject({
      type: "turn_failed",
      turnId,
      error: "prompt failed",
    });
    expect(asInternals<ACPSessionInternals>(session).activeForegroundTurnId).toBeNull();
  });

  test("flushes an image-only provider echo before a rejected turn finishes", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    let rejectPrompt!: (error: Error) => void;
    const prompt = vi.fn(
      () =>
        new Promise<PromptResponse>((_, reject) => {
          rejectPrompt = reject;
        }),
    );

    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    asInternals<ACPSessionInternals>(session).connection = openPromptConnection(prompt);
    session.subscribe((event) => events.push(event));

    const { turnId } = await session.startTurn([
      { type: "image", data: "AA==", mimeType: "image/png" },
    ]);
    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "image", data: "AA==", mimeType: "image/png" },
      } as SessionUpdate,
    });

    rejectPrompt(new Error("prompt failed"));
    await Promise.resolve();
    await Promise.resolve();

    expect(
      events.filter((event) => event.type === "timeline" || event.type === "turn_failed"),
    ).toEqual([
      {
        type: "timeline",
        provider: session.provider,
        item: { type: "user_message", text: "[image]" },
        turnId,
      },
      expect.objectContaining({ type: "turn_failed", turnId, error: "prompt failed" }),
    ]);
  });

  test("startTurn preserves JSON-RPC error details from a real ACP prompt response", async () => {
    const session = createSession();
    const clientToAgent = new TransformStream();
    const agentToClient = new TransformStream();
    const upstreamMessage =
      "Authentication failed: Please authenticate to continue. Run `/login` to log in.";
    const upstreamData = {
      cause: "auth_required",
      errorMessage: "Please authenticate to continue. Run `/login` to log in.",
    };
    const agentConnection = acpAgent()
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {},
        authMethods: [{ id: "windsurf-api-key", name: "API Key" }],
      }))
      .onRequest(methods.agent.session.new, async () => ({ sessionId: "session-1" }))
      .onRequest(methods.agent.session.prompt, async () => {
        throw new RequestError(-32000, upstreamMessage, upstreamData);
      })
      .onRequest(methods.agent.authenticate, async () => ({}))
      .onNotification(methods.agent.session.cancel, async () => {})
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const connection = acpClient()
      .onRequest(methods.client.session.requestPermission, async () => ({
        outcome: { outcome: "cancelled" },
      }))
      .onNotification(methods.client.session.update, async () => {})
      .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
    await connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "Paseo test", version: "dev" },
    });
    expect(agentConnection.signal.aborted).toBe(false);
    const sessionResponse = await connection.agent.request(methods.agent.session.new, {
      cwd: "/tmp/paseo-acp-test",
      mcpServers: [],
    });
    const turnFailed = new Promise<Extract<AgentStreamEvent, { type: "turn_failed" }>>(
      (resolve) => {
        session.subscribe((event) => {
          if (event.type === "turn_failed") {
            resolve(event);
          }
        });
      },
    );

    asInternals<ACPSessionInternals>(session).sessionId = sessionResponse.sessionId;
    asInternals<ACPSessionInternals>(session).connection = connection;

    await session.startTurn("hello");

    await expect(turnFailed).resolves.toMatchObject({
      error: expect.stringContaining(upstreamMessage),
      code: "-32000",
      diagnostic: expect.stringContaining("auth_required"),
    });
    await expect(turnFailed).resolves.toMatchObject({
      error: expect.not.stringContaining("[object Object]"),
    });
  });

  function fakeACPAgent(prompt: () => Promise<PromptResponse>) {
    return acpAgent()
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, async () => ({ sessionId: "session-1" }))
      .onRequest(methods.agent.session.prompt, prompt)
      .onRequest(methods.agent.authenticate, async () => ({}))
      .onNotification(methods.agent.session.cancel, async () => {});
  }

  async function connectInMemoryACPAgent(
    agentApp: ReturnType<typeof acpAgent>,
    options: { closeAfterPromptResponse?: boolean } = {},
  ): Promise<{
    agentConnection: AgentConnection;
    connection: ClientConnection;
    sessionId: string;
    closeTransport: () => Promise<void>;
  }> {
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    const agentOutput = agentToClient.writable.getWriter();
    const decoder = new TextDecoder();
    const agentConnection = agentApp.connect(
      ndJsonStream(
        new WritableStream<Uint8Array>({
          async write(chunk) {
            await agentOutput.write(chunk);
            if (options.closeAfterPromptResponse && decoder.decode(chunk).includes("stopReason")) {
              await agentOutput.close();
            }
          },
        }),
        clientToAgent.readable,
      ),
    );
    const connection = acpClient()
      .onRequest(methods.client.session.requestPermission, async () => ({
        outcome: { outcome: "cancelled" },
      }))
      .onNotification(methods.client.session.update, async () => {})
      .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
    await connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "Paseo test", version: "dev" },
    });
    const { sessionId } = await connection.agent.request(methods.agent.session.new, {
      cwd: "/tmp/paseo-acp-test",
      mcpServers: [],
    });
    return {
      agentConnection,
      connection,
      sessionId,
      closeTransport: () => agentOutput.close(),
    };
  }

  test("startTurn fails instead of hanging when the ACP connection has closed", async () => {
    const agent = await connectInMemoryACPAgent(
      fakeACPAgent(async () => ({ stopReason: "end_turn" })),
    );
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    asInternals<ACPSessionInternals>(session).sessionId = agent.sessionId;
    asInternals<ACPSessionInternals>(session).connection = agent.connection;

    await agent.closeTransport();
    await agent.connection.closed;

    await expect(session.startTurn("second")).rejects.toThrow("ACP agent disconnected");
    expect(events.some((event) => event.type === "turn_started")).toBe(false);
    expect(asInternals<ACPSessionInternals>(session).activeForegroundTurnId).toBeNull();
  }, 2_000);

  test("a prompt whose ACP transport closes mid-turn fails the turn", async () => {
    let promptReceived!: () => void;
    const received = new Promise<void>((resolve) => {
      promptReceived = resolve;
    });
    const agent = await connectInMemoryACPAgent(
      fakeACPAgent(() => {
        promptReceived();
        return new Promise(() => {});
      }),
    );
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    asInternals<ACPSessionInternals>(session).sessionId = agent.sessionId;
    asInternals<ACPSessionInternals>(session).connection = agent.connection;

    const { turnId } = await session.startTurn("hello");
    await received;
    await agent.closeTransport();

    await vi.waitFor(
      () =>
        expect(terminalEvents(events)).toEqual([
          expect.objectContaining({
            type: "turn_failed",
            turnId,
            error: "ACP agent disconnected",
          }),
        ]),
      { timeout: 1_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(terminalEvents(events)).toHaveLength(1);
    expect(asInternals<ACPSessionInternals>(session).activeForegroundTurnId).toBeNull();
  }, 3_000);

  test("a turn answered just before its ACP transport closes still completes", async () => {
    const agent = await connectInMemoryACPAgent(
      fakeACPAgent(async () => ({ stopReason: "end_turn" })),
      { closeAfterPromptResponse: true },
    );
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    asInternals<ACPSessionInternals>(session).sessionId = agent.sessionId;
    asInternals<ACPSessionInternals>(session).connection = agent.connection;

    const { turnId } = await session.startTurn("hello");
    await agent.connection.closed;
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(terminalEvents(events)).toEqual([
      expect.objectContaining({ type: "turn_completed", turnId }),
    ]);
  }, 3_000);
});

interface ACPCloseInternals {
  child: ChildProcess | null;
  connection: unknown;
  sessionId: string | null;
  activeForegroundTurnId: string | null;
  agentCapabilities: { sessionCapabilities?: { close?: unknown } } | null;
}

async function startTerminal(
  session: ACPAgentSession,
  child: ChildProcess,
  command = "sleep",
): Promise<string> {
  vi.spyOn(spawnUtils, "spawnProcess").mockReturnValue(child as ChildProcessWithoutNullStreams);
  const terminal = await session.createTerminal({
    sessionId: "session-1",
    command,
    args: ["60"],
  });
  vi.restoreAllMocks();
  return terminal.terminalId;
}

describe("ACPAgentSession close() tree-kill", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("close() flushes a buffered provider-owned user message before unsubscribing", async () => {
    const session = createSession();
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    asInternals<ACPCloseInternals>(session).sessionId = "session-1";

    await session.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "image", data: "AA==", mimeType: "image/png" },
      } as SessionUpdate,
    });
    expect(events).toEqual([]);

    await session.close();

    expect(events).toEqual([
      {
        type: "timeline",
        provider: session.provider,
        item: { type: "user_message", text: "[image]" },
      },
    ]);
  });

  test("close() terminates the main child process via the process tree", async () => {
    const terminator = new FakeTerminator();
    const session = createSession({ terminateProcess: terminator.terminate });
    const internals = asInternals<ACPCloseInternals>(session);

    const child = createTerminalChildStub();
    // The ACP host process is set by the live connect handshake, which has no
    // in-test seam; everything else is driven through the public API.
    internals.child = child;
    internals.connection = null;
    internals.sessionId = null;

    await session.close();

    expect(terminator.terminated).toContain(child);
    expect(child.kill).not.toHaveBeenCalled();
  });

  test("close() terminates the provider when cancel and closeSession never settle", async () => {
    vi.useFakeTimers();
    try {
      const terminator = new FakeTerminator();
      const session = createSession({ terminateProcess: terminator.terminate });
      const child = createTerminalChildStub();
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      const unstableCloseSession = vi.fn(() => new Promise<void>(() => undefined));
      const internals = asInternals<ACPCloseInternals>(session);
      internals.child = child;
      internals.sessionId = "session-1";
      internals.activeForegroundTurnId = "turn-1";
      internals.agentCapabilities = { sessionCapabilities: { close: {} } };
      internals.connection = fakeACPConnection({
        cancel,
        closeSession: unstableCloseSession,
      });

      let settled = false;
      const closing = (async () => {
        await session.close();
        settled = true;
      })();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(settled).toBe(true);
      expect(cancel).toHaveBeenCalledWith({ sessionId: "session-1" });
      expect(unstableCloseSession).toHaveBeenCalledWith({ sessionId: "session-1" });
      expect(terminator.terminated).toContain(child);
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });

  test("close() terminates running terminal child processes", async () => {
    const terminator = new FakeTerminator();
    const session = createSession({ terminateProcess: terminator.terminate });

    const terminalChild = createTerminalChildStub();
    await startTerminal(session, terminalChild);

    await session.close();

    expect(terminator.terminated).toContain(terminalChild);
    expect(terminalChild.kill).not.toHaveBeenCalled();
  });

  test("close() terminates terminal child processes in parallel", async () => {
    const terminator = new FakeTerminator("deferred");
    const session = createSession({ terminateProcess: terminator.terminate });

    const firstChild = createTerminalChildStub();
    const secondChild = createTerminalChildStub();
    await startTerminal(session, firstChild);
    await startTerminal(session, secondChild);

    const close = session.close();
    await Promise.resolve();

    expect(terminator.terminated).toEqual([firstChild, secondChild]);

    terminator.releaseAll();
    await close;
  });

  test("killTerminal terminates the terminal process tree without a direct SIGTERM", async () => {
    const terminator = new FakeTerminator();
    const session = createSession({ terminateProcess: terminator.terminate });

    const child = createTerminalChildStub();
    const terminalId = await startTerminal(session, child);

    await session.killTerminal({ sessionId: "session-1", terminalId });

    expect(terminator.terminated).toContain(child);
    expect(child.kill).not.toHaveBeenCalled();
  });

  test("releaseTerminal terminates and removes a running terminal", async () => {
    const terminator = new FakeTerminator();
    const session = createSession({ terminateProcess: terminator.terminate });

    const child = createTerminalChildStub();
    const terminalId = await startTerminal(session, child);

    await session.releaseTerminal({ sessionId: "session-1", terminalId });

    expect(terminator.terminated).toContain(child);
    expect(child.kill).not.toHaveBeenCalled();
    await expect(session.terminalOutput({ sessionId: "session-1", terminalId })).rejects.toThrow(
      `Unknown terminal '${terminalId}'`,
    );
  });
});

describe("ACPAgentSession initialization cleanup", () => {
  test("rejects a resume whose working directory was deleted instead of crashing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-acp-deleted-cwd-"));
    const deletedCwd = path.join(root, "worktree");
    const terminator = new FakeTerminator();
    const session = new ACPAgentSession(
      { provider: "test-acp", cwd: deletedCwd },
      {
        provider: "test-acp",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, "-e", "process.stdin.resume()"],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
        },
        handle: { provider: "test-acp", sessionId: "archived-session" },
        terminateProcess: terminator.terminate,
      },
    );

    try {
      await expect(session.initializeResumedSession()).rejects.toThrow("ENOENT");
      expect(terminator.terminated).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("terminates the ACP process when session/new fails", async () => {
    const terminator = new FakeTerminator();
    const child = createProbeChildStub();

    class FailingNewSession extends ACPAgentSession {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child,
          connection: fakeACPConnection({
            newSession: vi.fn().mockRejectedValue(new Error("session/new failed")),
          }) as unknown as ClientConnection,
          initialize: { agentCapabilities: {} },
        };
      }
    }

    const session = new FailingNewSession(
      { provider: "copilot", cwd: "/tmp/paseo-acp-test" },
      {
        provider: "copilot",
        logger: createTestLogger(),
        defaultCommand: ["copilot", "--acp"],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
        },
        terminateProcess: terminator.terminate,
      },
    );

    await expect(session.initializeNewSession()).rejects.toThrow("session/new failed");

    expect(terminator.terminated).toContain(child);
  });

  test("terminates the ACP process when session/load fails", async () => {
    const terminator = new FakeTerminator();
    const child = createProbeChildStub();

    class FailingLoadSession extends ACPAgentSession {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child,
          connection: fakeACPConnection({
            loadSession: vi.fn().mockRejectedValue(new Error("session/load failed")),
          }) as unknown as ClientConnection,
          initialize: { agentCapabilities: { loadSession: true } },
        };
      }
    }

    const session = new FailingLoadSession(
      { provider: "cursor", cwd: "/tmp/paseo-acp-test" },
      {
        provider: "cursor",
        logger: createTestLogger(),
        defaultCommand: ["cursor-agent", "acp"],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
        },
        handle: { provider: "cursor", sessionId: "session-1" },
        terminateProcess: terminator.terminate,
      },
    );

    await expect(session.initializeResumedSession()).rejects.toThrow("session/load failed");

    expect(terminator.terminated).toContain(child);
  });
});

describe("ACPAgentClient probe cleanup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("terminates the probe process tree and closes its stdio", async () => {
    const terminator = new FakeTerminator();
    const child = createProbeChildStub();

    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child,
          connection: fakeACPConnection({
            newSession: vi.fn().mockResolvedValue({
              modes: null,
              models: null,
              configOptions: [],
            }),
          }),
          initialize: { agentCapabilities: {} },
        } as unknown as SpawnedACPProcess;
      }
    }

    const client = new TestACPAgentClient({
      provider: "claude-acp",
      logger: createTestLogger(),
      defaultCommand: ["claude", "--acp"],
      defaultModes: [],
      terminateProcess: terminator.terminate,
    });

    await client.fetchCatalog({ scope: "workspace", cwd: "/tmp/acp-models", force: false });

    expect(terminator.terminated).toContain(child);
    expect(child.stdin.destroyed).toBe(true);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
  });

  test("closes the native catalog probe session before terminating its process", async () => {
    const terminator = new FakeTerminator();
    const child = createProbeChildStub();
    const closeSession = vi.fn().mockImplementation(async () => {
      expect(terminator.terminated).toEqual([]);
      return {};
    });

    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child,
          connection: fakeACPConnection({
            newSession: vi.fn().mockResolvedValue({
              sessionId: "catalog-probe-session",
              modes: null,
              models: null,
              configOptions: [],
            }),
            closeSession,
          }),
          initialize: { agentCapabilities: { sessionCapabilities: { close: {} } } },
        } as unknown as SpawnedACPProcess;
      }
    }

    const client = new TestACPAgentClient({
      provider: "claude-acp",
      logger: createTestLogger(),
      defaultCommand: ["claude", "--acp"],
      defaultModes: [],
      terminateProcess: terminator.terminate,
    });

    await client.fetchCatalog({ scope: "workspace", cwd: "/tmp/acp-models", force: false });

    expect(closeSession).toHaveBeenCalledWith({ sessionId: "catalog-probe-session" });
    expect(terminator.terminated).toContain(child);
  });

  test("closes a catalog probe session that finishes being created after refresh aborts", async () => {
    const terminator = new FakeTerminator();
    const child = createProbeChildStub();
    const abort = new AbortController();
    let resolveNewSession!: (value: {
      sessionId: string;
      modes: null;
      models: null;
      configOptions: [];
    }) => void;
    const newSession = vi.fn(
      () =>
        new Promise<{
          sessionId: string;
          modes: null;
          models: null;
          configOptions: [];
        }>((resolve) => {
          resolveNewSession = resolve;
        }),
    );
    const closeSession = vi.fn().mockResolvedValue({});

    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child,
          connection: fakeACPConnection({ newSession, closeSession }),
          initialize: { agentCapabilities: { sessionCapabilities: { close: {} } } },
        } as unknown as SpawnedACPProcess;
      }
    }

    const client = new TestACPAgentClient({
      provider: "claude-acp",
      logger: createTestLogger(),
      defaultCommand: ["claude", "--acp"],
      defaultModes: [],
      terminateProcess: terminator.terminate,
    });
    const context: ProviderRefreshContext = {
      signal: abort.signal,
      runActivity: async (_name, operation) => await operation(),
    };
    const catalog = client.fetchCatalog(
      { scope: "workspace", cwd: "/tmp/acp-models", force: false },
      context,
    );
    await vi.waitFor(() => expect(newSession).toHaveBeenCalledOnce());

    abort.abort(new Error("refresh cancelled"));
    resolveNewSession({
      sessionId: "late-catalog-probe-session",
      modes: null,
      models: null,
      configOptions: [],
    });

    await expect(catalog).rejects.toThrow("refresh cancelled");
    expect(closeSession).toHaveBeenCalledWith({ sessionId: "late-catalog-probe-session" });
    expect(terminator.terminated).toContain(child);
  });

  test("closes the native feature probe session before terminating its process", async () => {
    const terminator = new FakeTerminator();
    const child = createProbeChildStub();
    const closeSession = vi.fn().mockResolvedValue({});

    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child,
          connection: fakeACPConnection({
            newSession: vi.fn().mockResolvedValue({
              sessionId: "feature-probe-session",
              modes: null,
              models: null,
              configOptions: [copilotAgentConfigOption("Probe Agent")],
            }),
            closeSession,
          }),
          initialize: { agentCapabilities: { sessionCapabilities: { close: {} } } },
        } as unknown as SpawnedACPProcess;
      }
    }

    const client = new TestACPAgentClient({
      provider: "copilot",
      logger: createTestLogger(),
      defaultCommand: ["copilot", "--acp"],
      defaultModes: [],
      configFeatureOptions: [COPILOT_AGENT_FEATURE_OPTION],
      terminateProcess: terminator.terminate,
    });

    await client.listControls({ provider: "copilot", cwd: "/tmp/acp-features" });

    expect(closeSession).toHaveBeenCalledWith({ sessionId: "feature-probe-session" });
    expect(terminator.terminated).toContain(child);
  });

  test("still terminates the probe when native session close fails", async () => {
    const terminator = new FakeTerminator();
    const child = createProbeChildStub();

    class TestACPAgentClient extends ACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child,
          connection: fakeACPConnection({
            newSession: vi.fn().mockResolvedValue({
              sessionId: "catalog-probe-session",
              modes: null,
              models: null,
              configOptions: [],
            }),
            closeSession: vi.fn().mockRejectedValue(new Error("close failed")),
          }),
          initialize: { agentCapabilities: { sessionCapabilities: { close: {} } } },
        } as unknown as SpawnedACPProcess;
      }
    }

    const client = new TestACPAgentClient({
      provider: "claude-acp",
      logger: createTestLogger(),
      defaultCommand: ["claude", "--acp"],
      defaultModes: [],
      terminateProcess: terminator.terminate,
    });

    await client.fetchCatalog({ scope: "workspace", cwd: "/tmp/acp-models", force: false });

    expect(terminator.terminated).toContain(child);
  });

  test("keeps a session visible and cleans up after its history load times out", async () => {
    vi.useFakeTimers();
    try {
      const terminator = new FakeTerminator();
      const child = createProbeChildStub();
      const loadSession = vi.fn(async () => await new Promise(() => undefined));

      class TestACPAgentClient extends ACPAgentClient {
        protected override async spawnProcess(): Promise<SpawnedACPProcess> {
          return {
            child,
            connection: fakeACPConnection({
              listSessions: vi.fn().mockResolvedValue({
                sessions: [
                  {
                    sessionId: "slow-session",
                    cwd: "/tmp/acp-import",
                    title: "Slow but real",
                    updatedAt: "2026-09-04T20:00:00.000Z",
                  },
                ],
                nextCursor: null,
              }),
              loadSession,
              closeSession: vi.fn().mockResolvedValue({}),
            }),
            initialize: {
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { list: {}, close: {} },
              },
            },
          } as unknown as SpawnedACPProcess;
        }
      }

      const client = new TestACPAgentClient({
        provider: "claude-acp",
        logger: createTestLogger(),
        defaultCommand: ["claude", "--acp"],
        defaultModes: [],
        terminateProcess: terminator.terminate,
      });
      const listing = client.listImportableSessions({ limit: 1 });
      await vi.waitFor(() => expect(loadSession).toHaveBeenCalledOnce());

      await vi.advanceTimersByTimeAsync(30_000);

      await expect(listing).resolves.toEqual([
        {
          providerHandleId: "slow-session",
          cwd: "/tmp/acp-import",
          title: "Slow but real",
          firstPromptPreview: null,
          lastPromptPreview: null,
          lastActivityAt: new Date("2026-09-04T20:00:00.000Z"),
        },
      ]);
      expect(terminator.terminated).toContain(child);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ACP session/load invariant — cwd and mcpServers always passed", () => {
  /**
   * Shared factory: creates an ACPAgentSession subclass whose spawnProcess
   * returns stubbed ACP internals so tests can inspect connection method calls
   * without spawning real processes. Each call produces fresh vi.fn() stubs.
   */
  function makeTestSession(args: {
    capabilities?: AgentCapabilityFlags;
    handle: AgentPersistenceHandle;
    loadSession?: ReturnType<typeof vi.fn>;
    unstableResumeSession?: ReturnType<typeof vi.fn>;
  }) {
    const loadSession =
      args.loadSession ??
      vi.fn().mockResolvedValue({
        sessionId: "session-1",
        modes: null,
        models: null,
        configOptions: [],
      });
    const unstableResumeSession =
      args.unstableResumeSession ??
      vi.fn().mockResolvedValue({
        sessionId: "session-1",
        modes: null,
        models: null,
        configOptions: [],
      });

    class TestSession extends ACPAgentSession {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: createProbeChildStub(),
          connection: fakeACPConnection({
            prompt: vi.fn(),
            loadSession,
            resumeSession: unstableResumeSession,
          }) as unknown as ClientConnection,
          initialize: { agentCapabilities: args.capabilities ?? {} },
        } as unknown as SpawnedACPProcess;
      }
    }

    // Pass handle through the typed constructor option (no private-field casts).
    const session = new TestSession(
      { provider: "claude-acp", cwd: "/tmp/paseo-acp-test" },
      {
        provider: "claude-acp",
        logger: createTestLogger(),
        defaultCommand: ["claude", "--acp"],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
          ...args.capabilities,
        },
        handle: args.handle,
      },
    );

    return { session, loadSession, unstableResumeSession };
  }

  test("loadSession is always called with sessionId, cwd, and mcpServers even when mcpServers is empty", async () => {
    const { session, loadSession } = makeTestSession({
      capabilities: { loadSession: true, supportsMcpServers: true },
      handle: { sessionId: "session-1", provider: "claude-acp" },
    });

    await session.initializeResumedSession();

    expect(loadSession).toHaveBeenCalledWith({
      sessionId: "session-1",
      cwd: "/tmp/paseo-acp-test",
      mcpServers: [],
    });
  });

  test("preserves assistant message IDs from loadSession replay", async () => {
    let session!: ACPAgentSession;
    const loadSession = async () => {
      await session.sessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "assistant-replay-1",
          content: { type: "text", text: "Welcome back" },
        } as SessionUpdate,
      });
      return {
        sessionId: "session-1",
        modes: null,
        models: null,
        configOptions: [],
      };
    };
    ({ session } = makeTestSession({
      capabilities: { loadSession: true },
      handle: { sessionId: "session-1", provider: "claude-acp" },
      loadSession,
    }));

    await session.initializeResumedSession();

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }
    expect(history).toEqual([
      {
        type: "timeline",
        provider: "claude-acp",
        item: {
          type: "assistant_message",
          text: "Welcome back",
          messageId: "assistant-replay-1",
        },
      },
    ]);
  });

  test("coalesces an ID-less text and image user message during loadSession replay", async () => {
    let session!: ACPAgentSession;
    const loadSession = async () => {
      await session.sessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "hey" },
        } as SessionUpdate,
      });
      await session.sessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "image", data: "AA==", mimeType: "image/png" },
        } as SessionUpdate,
      });
      await session.sessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "assistant-replay-1",
          content: { type: "text", text: "Hello" },
        } as SessionUpdate,
      });
      return {
        sessionId: "session-1",
        modes: null,
        models: null,
        configOptions: [],
      };
    };
    ({ session } = makeTestSession({
      capabilities: { loadSession: true },
      handle: { sessionId: "session-1", provider: "test-acp" },
      loadSession,
    }));

    await session.initializeResumedSession();

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) {
      history.push(event);
    }
    expect(history).toEqual([
      {
        type: "timeline",
        provider: session.provider,
        item: { type: "user_message", text: "hey[image]" },
      },
      {
        type: "timeline",
        provider: session.provider,
        item: {
          type: "assistant_message",
          text: "Hello",
          messageId: "assistant-replay-1",
        },
      },
    ]);
  });

  test("omits hidden provider prompts during loadSession replay", async () => {
    let session!: ACPAgentSession;
    const loadSession = async () => {
      for (const update of [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Hello" } },
        {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "reminder" },
          _meta: { hideFromScrollback: true },
        },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } },
      ] as SessionUpdate[]) {
        await session.sessionUpdate({ sessionId: "session-1", update });
      }
      return { sessionId: "session-1", modes: null, models: null, configOptions: [] };
    };
    ({ session } = makeTestSession({
      capabilities: { loadSession: true },
      handle: { sessionId: "session-1", provider: "test-acp" },
      loadSession,
    }));
    await session.initializeResumedSession();
    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) history.push(event);
    expect(
      history.filter((event) => event.type === "timeline" && event.item.type === "user_message"),
    ).toEqual([
      {
        type: "timeline",
        provider: session.provider,
        item: { type: "user_message", text: "Hello" },
      },
    ]);
  });

  test("assigns stable fallback IDs to ID-less assistant messages during loadSession replay", async () => {
    let session!: ACPAgentSession;
    const loadSession = async () => {
      for (const text of ["Loaded", " response"]) {
        await session.sessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          } as SessionUpdate,
        });
      }
      await session.sessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Follow up" },
        } as SessionUpdate,
      });
      await session.sessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Loaded second response" },
        } as SessionUpdate,
      });
      return {
        sessionId: "session-1",
        modes: null,
        models: null,
        configOptions: [],
      };
    };
    ({ session } = makeTestSession({
      capabilities: { loadSession: true },
      handle: { sessionId: "session-1", provider: "claude-acp" },
      loadSession,
    }));

    await session.initializeResumedSession();

    const assistantMessages: Array<{ text: string; messageId?: string }> = [];
    for await (const event of session.streamHistory()) {
      if (event.type === "timeline" && event.item.type === "assistant_message") {
        assistantMessages.push(event.item);
      }
    }
    expect(assistantMessages).toHaveLength(3);
    expect(assistantMessages[0].messageId).toEqual(expect.any(String));
    expect(assistantMessages[1].messageId).toBe(assistantMessages[0].messageId);
    expect(assistantMessages[2].messageId).toEqual(expect.any(String));
    expect(assistantMessages[2].messageId).not.toBe(assistantMessages[0].messageId);
  });

  test("separates ID-less assistant replies around hidden prompts", async () => {
    let session!: ACPAgentSession;
    const loadSession = async () => {
      for (const update of [
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First" } },
        {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "reminder" },
          _meta: { hideFromScrollback: true },
        },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Second" } },
      ] as SessionUpdate[]) {
        await session.sessionUpdate({ sessionId: "session-1", update });
      }
      return { sessionId: "session-1", modes: null, models: null, configOptions: [] };
    };
    ({ session } = makeTestSession({
      capabilities: { loadSession: true },
      handle: { sessionId: "session-1", provider: "test-acp" },
      loadSession,
    }));
    await session.initializeResumedSession();
    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) history.push(event);
    expect(history).toEqual([
      {
        type: "timeline",
        provider: session.provider,
        item: { type: "assistant_message", text: "First", messageId: expect.any(String) },
      },
      {
        type: "timeline",
        provider: session.provider,
        item: { type: "assistant_message", text: "Second", messageId: expect.any(String) },
      },
    ]);
    const ids = history.flatMap((event) =>
      event.type === "timeline" && event.item.type === "assistant_message"
        ? [event.item.messageId]
        : [],
    );
    expect(ids[0]).not.toBe(ids[1]);
  });

  test("loadSession is always called with mcpServers even when supportsMcpServers is false", async () => {
    const { session, loadSession } = makeTestSession({
      capabilities: { loadSession: true, supportsMcpServers: false },
      handle: { sessionId: "session-1", provider: "claude-acp" },
    });

    await session.initializeResumedSession();

    // Even with supportsMcpServers=false, mcpServers: [] must still be passed
    expect(loadSession).toHaveBeenCalledWith({
      sessionId: "session-1",
      cwd: "/tmp/paseo-acp-test",
      mcpServers: [],
    });
  });

  test("unstable_resumeSession is always called with sessionId, cwd, and mcpServers", async () => {
    const { session, unstableResumeSession } = makeTestSession({
      capabilities: { sessionCapabilities: { resume: {} } },
      handle: { sessionId: "session-1", provider: "claude-acp" },
    });

    await session.initializeResumedSession();

    expect(unstableResumeSession).toHaveBeenCalledWith({
      sessionId: "session-1",
      cwd: "/tmp/paseo-acp-test",
      mcpServers: [],
    });
  });
});

const SILENT_CLOSE_ACP_AGENT = `
import { writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
const { agent, methods, PROTOCOL_VERSION, ndJsonStream } = await import(process.env.ACP_SDK_URL);
writeFileSync(process.env.ACP_PID_FILE, String(process.pid));
agent()
  .onRequest(methods.agent.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { sessionCapabilities: { close: {} } },
  }))
  .onRequest(methods.agent.session.new, async () => ({ sessionId: "silent-close-session" }))
  .onRequest(methods.agent.authenticate, async () => ({}))
  .onNotification(methods.agent.session.cancel, async () => {})
  .onRequest(methods.agent.session.close, () => new Promise(() => {}))
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([promise.then(() => true), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

interface SilentCloseProvider {
  session: ACPAgentSession;
  readPid(): Promise<number>;
  dispose(): Promise<void>;
}

async function startSilentCloseProvider(): Promise<SilentCloseProvider> {
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-silent-close-"));
  const agentScript = path.join(dir, "agent.mjs");
  const pidFile = path.join(dir, "agent.pid");
  await writeFile(agentScript, SILENT_CLOSE_ACP_AGENT);
  const session = new ACPAgentSession(
    { provider: "silent-close-acp", cwd: dir },
    {
      provider: "silent-close-acp",
      logger: createTestLogger(),
      defaultCommand: [process.execPath, agentScript],
      defaultModes: [],
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      launchEnv: {
        ACP_SDK_URL: pathToFileURL(
          createRequire(import.meta.url).resolve("@agentclientprotocol/sdk"),
        ).href,
        ACP_PID_FILE: pidFile,
      },
    },
  );
  const readPid = async () => Number(await readFile(pidFile, "utf8"));
  return {
    session,
    readPid,
    async dispose() {
      const pid = await readPid().catch(() => null);
      if (pid !== null && isProcessAlive(pid)) {
        process.kill(pid, "SIGKILL");
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("ACPAgentSession close() with an unresponsive provider", () => {
  let provider: SilentCloseProvider | null = null;

  afterEach(async () => {
    await provider?.dispose();
    provider = null;
  });

  test("terminates a provider that never answers session/close", async () => {
    provider = await startSilentCloseProvider();
    await provider.session.initializeNewSession();
    const pid = await provider.readPid();
    expect(isProcessAlive(pid)).toBe(true);

    expect(await settlesWithin(provider.session.close(), 8_000)).toBe(true);
    expect(isProcessAlive(pid)).toBe(false);
  }, 15_000);
});

const EXITING_ACP_AGENT = `
import { Readable, Writable } from "node:stream";
const { agent, methods, PROTOCOL_VERSION, ndJsonStream } = await import(process.env.ACP_SDK_URL);
agent()
  .onRequest(methods.agent.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {},
  }))
  .onRequest(methods.agent.session.new, async () => ({ sessionId: "exiting-session" }))
  .onRequest(methods.agent.authenticate, async () => ({}))
  .onNotification(methods.agent.session.cancel, async () => {})
  .onRequest(methods.agent.session.prompt, async ({ params: { prompt } }) => {
    if (prompt[0]?.text === "crash") {
      process.stderr.write("fixture crash\\n");
      process.exit(3);
    }
    setTimeout(() => process.exit(0), 100);
    return { stopReason: "end_turn" };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`;

describe("ACPAgentSession after its provider process exits", () => {
  let dir: string | null = null;
  let session: ACPAgentSession | null = null;

  afterEach(async () => {
    await session?.close();
    session = null;
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  async function startExitingProvider(): Promise<ACPAgentSession> {
    dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-exiting-"));
    const agentScript = path.join(dir, "agent.mjs");
    await writeFile(agentScript, EXITING_ACP_AGENT);
    session = new ACPAgentSession(
      { provider: "exiting-acp", cwd: dir },
      {
        provider: "exiting-acp",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, agentScript],
        defaultModes: [],
        capabilities: { supportsStreaming: true, supportsSessionPersistence: true },
        launchEnv: {
          ACP_SDK_URL: pathToFileURL(
            createRequire(import.meta.url).resolve("@agentclientprotocol/sdk"),
          ).href,
        },
      },
    );
    await session.initializeNewSession();
    return session;
  }

  test("startTurn after the provider exits while idle fails instead of hanging", async () => {
    const provider = await startExitingProvider();
    const events: AgentStreamEvent[] = [];
    provider.subscribe((event) => events.push(event));
    const internals = asInternals<{ child: ChildProcess; connection: ClientConnection }>(provider);
    const { child, connection } = internals;

    const { turnId } = await provider.startTurn("first");
    await vi.waitFor(() =>
      expect(terminalEvents(events)).toEqual([
        expect.objectContaining({ type: "turn_completed", turnId }),
      ]),
    );
    if (child.exitCode === null) await once(child, "exit");
    await connection.closed;

    await expect(provider.startTurn("second")).rejects.toThrow(
      "ACP agent disconnected (exit code 0)",
    );
    expect(terminalEvents(events)).toHaveLength(1);
  }, 10_000);

  test("a provider that crashes mid-turn still reports its exit status", async () => {
    const provider = await startExitingProvider();
    const events: AgentStreamEvent[] = [];
    provider.subscribe((event) => events.push(event));

    const { turnId } = await provider.startTurn("crash");
    await vi.waitFor(() => expect(terminalEvents(events)).toHaveLength(1), { timeout: 3_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(terminalEvents(events)).toEqual([
      expect.objectContaining({
        type: "turn_failed",
        turnId,
        error: "ACP agent exited unexpectedly (3)",
      }),
    ]);
  }, 10_000);
});

// An ACP agent that advertises two models (or none, with ACP_ADVERTISE_MODELS=none) but,
// like Cline, runs any model id it is given.
const PERMISSIVE_MODEL_ACP_AGENT = `
import { Readable, Writable } from "node:stream";
const { agent, methods, PROTOCOL_VERSION, ndJsonStream } = await import(process.env.ACP_SDK_URL);
let currentModelId = "advertised-default";
const modelState = () =>
  process.env.ACP_ADVERTISE_MODELS === "none"
    ? undefined
    : {
        currentModelId,
        availableModels: [
          { modelId: "advertised-default", name: "Advertised default" },
          { modelId: "advertised-other", name: "Advertised other" },
        ],
      };
agent()
  .onRequest(methods.agent.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
  }))
  .onRequest(methods.agent.session.new, async () => ({
    sessionId: "permissive-session",
    models: modelState(),
  }))
  .onRequest(methods.agent.session.load, async () => ({ models: modelState() }))
  .onRequest("session/set_model", (params) => params, async ({ params }) => {
    currentModelId = params.modelId;
    return {};
  })
  .onRequest(methods.agent.authenticate, async () => ({}))
  .onNotification(methods.agent.session.cancel, async () => {})
  .onRequest(methods.agent.session.prompt, async () => ({ stopReason: "end_turn" }))
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`;

describe("ACP idle runtime cleanup", () => {
  test("pending permissions veto cleanup until answered", async () => {
    const session = createSession();
    try {
      expect(await session.canStopRuntime()).toBe(true);
      const permission = session.requestPermission({
        sessionId: "session-1",
        toolCall: { toolCallId: "tool-1", title: "Run command", status: "pending" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      expect(await session.canStopRuntime()).toBe(false);
      await session.respondToPermission(session.getPendingPermissions()[0]!.id, {
        behavior: "allow",
      });
      await permission;
      expect(await session.canStopRuntime()).toBe(true);
    } finally {
      await session.close();
    }
  });

  test("a failed terminal spawn does not pin the runtime or discard its diagnostic", async () => {
    const session = createSession();
    try {
      const terminal = await session.createTerminal({
        sessionId: "session-1",
        command: path.join(tmpdir(), "paseo-no-such-command", "missing"),
      });
      await expect(
        session.waitForTerminalExit({ sessionId: "session-1", ...terminal }),
      ).rejects.toThrow("ENOENT");
      expect(await session.canStopRuntime()).toBe(true);
      expect(
        (await session.terminalOutput({ sessionId: "session-1", ...terminal })).output,
      ).toContain("ENOENT");
      await session.releaseTerminal({ sessionId: "session-1", ...terminal });
      expect(await session.canStopRuntime()).toBe(true);
    } finally {
      await session.close();
    }
  });

  test("retains a quiet terminal after a finished turn, then waits a fresh idle hour after exit", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-idle-"));
    const agentScript = path.join(dir, "agent.mjs");
    await writeFile(agentScript, PERMISSIVE_MODEL_ACP_AGENT);
    const session = new ACPAgentSession(
      { provider: "test-acp", cwd: dir },
      {
        provider: "test-acp",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, agentScript],
        defaultModes: [],
        capabilities: { supportsStreaming: true, supportsSessionPersistence: true },
        launchEnv: {
          ACP_SDK_URL: pathToFileURL(
            createRequire(import.meta.url).resolve("@agentclientprotocol/sdk"),
          ).href,
        },
      },
    );
    const hour = 60 * 60_000;
    let now = 0;
    let closed = false;
    const candidate = {
      identity: session,
      agentId: "test-agent",
      parentAgentId: undefined,
      provider: session.provider,
      sessionId: "permissive-session",
      lastActivityAt: 0,
      isEligible: () => !closed,
      canStopRuntime: (session as AgentSession).canStopRuntime?.bind(session),
      async closeIfEligible(revalidate: () => boolean) {
        if (!revalidate()) return false;
        await session.close();
        closed = true;
        return true;
      },
    };
    const cleanup = createIdleRuntimeCleanup({
      enabled: true,
      now: () => now,
      runtimes: () => (closed ? [] : [candidate]),
      schedule: () => () => {},
      logger: createTestLogger(),
    });
    try {
      await session.initializeNewSession();
      const completed = new Promise<void>((resolve) =>
        session.subscribe((event) => {
          if (event.type === "turn_completed") resolve();
        }),
      );
      let activeTurnSafety: Promise<boolean> | undefined;
      session.subscribe((event) => {
        if (event.type === "turn_started") activeTurnSafety = session.canStopRuntime();
      });
      await session.startTurn("Finish this foreground turn");
      await expect(activeTurnSafety).resolves.toBe(false);
      await completed;
      expect(await session.canStopRuntime()).toBe(true);
      await session.sessionUpdate({
        sessionId: candidate.sessionId,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "buffered" },
        },
      });
      expect(await session.canStopRuntime()).toBe(false);
      await session.sessionUpdate({
        sessionId: candidate.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "flush" },
        },
      });
      expect(await session.canStopRuntime()).toBe(true);
      const terminal = await session.createTerminal({
        sessionId: candidate.sessionId,
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
      });
      now = 2 * hour;
      expect((await cleanup.sweep()).collected).toEqual([]);
      expect(closed).toBe(false);
      expect(await session.terminalOutput({ sessionId: candidate.sessionId, ...terminal })).toEqual(
        {
          output: "",
          truncated: false,
          exitStatus: undefined,
        },
      );
      await session.killTerminal({ sessionId: candidate.sessionId, ...terminal });
      await session.waitForTerminalExit({ sessionId: candidate.sessionId, ...terminal });
      expect((await cleanup.sweep()).collected).toEqual([]);
      now += hour - 1;
      expect((await cleanup.sweep()).collected).toEqual([]);
      now += 1;
      expect((await cleanup.sweep()).collected).toEqual([
        {
          agentId: candidate.agentId,
          provider: candidate.provider,
          sessionId: candidate.sessionId,
        },
      ]);
      expect(closed).toBe(true);
    } finally {
      await cleanup.close();
      await session.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("custom ACP provider with configured models", () => {
  let dir: string;
  let agentScript: string;
  let session: AgentSession | null = null;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-configured-models-"));
    agentScript = path.join(dir, "agent.mjs");
    await writeFile(agentScript, PERMISSIVE_MODEL_ACP_AGENT);
  });

  afterEach(async () => {
    await session?.close();
    session = null;
    await rm(dir, { recursive: true, force: true });
  });

  function buildRegistry(
    override: {
      models?: Array<{ id: string; label: string }>;
      additionalModels?: Array<{ id: string; label: string }>;
    },
    agentEnv: Record<string, string> = {},
  ) {
    return buildProviderRegistry(createTestLogger(), {
      providerOverrides: {
        permissive: {
          extends: "acp",
          label: "Permissive",
          command: [process.execPath, agentScript],
          env: {
            ACP_SDK_URL: pathToFileURL(
              createRequire(import.meta.url).resolve("@agentclientprotocol/sdk"),
            ).href,
            ...agentEnv,
          },
          ...override,
        },
      },
    });
  }

  async function createSessionOnModel(
    registry: ReturnType<typeof buildRegistry>,
    model: string,
  ): Promise<AgentSession> {
    const client = registry.permissive.createClient(createTestLogger());
    session = await client.createSession({ provider: "permissive", cwd: dir, model });
    return session;
  }

  test("runs on a model added through additionalModels that the agent does not advertise", async () => {
    const registry = buildRegistry({
      additionalModels: [{ id: "stealth/pixel-canary", label: "Pixel Canary" }],
    });

    const created = await createSessionOnModel(registry, "stealth/pixel-canary");

    expect((await created.getRuntimeInfo()).model).toBe("stealth/pixel-canary");
  });

  test("runs on a model from a replacement models list that the agent does not advertise", async () => {
    const registry = buildRegistry({
      models: [{ id: "stealth/pixel-canary", label: "Pixel Canary" }],
    });

    const created = await createSessionOnModel(registry, "stealth/pixel-canary");

    expect((await created.getRuntimeInfo()).model).toBe("stealth/pixel-canary");
  });

  test("runs on a model from additionalModels when the agent advertises no models", async () => {
    const registry = buildRegistry(
      { additionalModels: [{ id: "stealth/pixel-canary", label: "Pixel Canary" }] },
      { ACP_ADVERTISE_MODELS: "none" },
    );

    const created = await createSessionOnModel(registry, "stealth/pixel-canary");

    expect((await created.getRuntimeInfo()).model).toBe("stealth/pixel-canary");
  });

  test("resumes on a model added through additionalModels that the agent does not advertise", async () => {
    const registry = buildRegistry({
      additionalModels: [{ id: "stealth/pixel-canary", label: "Pixel Canary" }],
    });
    const client = registry.permissive.createClient(createTestLogger());

    session = await client.resumeSession(
      { provider: "permissive", sessionId: "permissive-session", metadata: { cwd: dir } },
      { model: "stealth/pixel-canary" },
    );

    expect((await session.getRuntimeInfo()).model).toBe("stealth/pixel-canary");
  });

  test("keeps the agent's model when the requested model is neither advertised nor configured", async () => {
    const registry = buildRegistry({
      additionalModels: [{ id: "stealth/pixel-canary", label: "Pixel Canary" }],
    });

    const created = await createSessionOnModel(registry, "stale/removed-model");

    expect((await created.getRuntimeInfo()).model).toBe("advertised-default");
  });
});

describe("ACPAgentSession launch wrap against an ACP agent", () => {
  const fakeAgentPath = fileURLToPath(new URL("./test-utils/fake-acp-agent.mjs", import.meta.url));

  test("starts the agent and its terminals behind the session's wrap", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-acp-wrap-"));
    const record = path.join(root, "launches.jsonl");
    const launcher = path.join(root, "launcher.cjs");
    await writeFile(
      launcher,
      `
      const [, , ...argv] = process.argv;
      require("node:fs").appendFileSync(${JSON.stringify(record)}, JSON.stringify(argv) + "\\n");
      const child = require("node:child_process").spawn(argv[0], argv.slice(1), { stdio: "inherit" });
      child.on("exit", (code) => process.exit(code ?? 1));
    `,
    );
    const session = new ACPAgentSession(
      { provider: "acp", cwd: root },
      {
        provider: "acp",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, fakeAgentPath, "{}"],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        wrap: [process.execPath, launcher],
      },
    );
    try {
      await session.initializeNewSession();
      const { terminalId } = await session.createTerminal({
        sessionId: "session-1",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        cwd: root,
      });
      await expect(
        session.waitForTerminalExit({ sessionId: "session-1", terminalId }),
      ).resolves.toMatchObject({ exitCode: 0 });

      const launches = (await readFile(record, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(launches).toEqual([
        [process.execPath, fakeAgentPath, "{}"],
        [process.execPath, "-e", "process.exit(0)"],
      ]);
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("ACPAgentSession interrupt settlement and hung-cancel retirement (#3256)", () => {
  function createLiveSession(
    cwd: string,
    scriptPath: string,
    options: { interruptGraceMs?: number; interruptKillGraceMs?: number } = {},
  ): ACPAgentSession {
    return new ACPAgentSession(
      { provider: "acp-test", cwd },
      {
        provider: "acp-test",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, scriptPath],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: false,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        ...options,
      },
    );
  }

  function hasToolCallEvent(events: AgentStreamEvent[]): boolean {
    return events.some((event) => event.type === "timeline" && event.item.type === "tool_call");
  }

  test("waits for a responsive ACP child to settle on interrupt without killing the process", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-responsive-int-"));
    const pidLog = path.join(dir, "pids.log");
    const methodLog = path.join(dir, "methods.jsonl");
    const scriptPath = await writeControllableAcpScript(dir, {
      pidLog,
      methodLog,
      cancelMode: "responsive",
      resumeMode: "load",
      responsiveDelayMs: 60,
    });
    // The default grace: a short one expires on a slow runner and retires the child under test.
    const session = createLiveSession(dir, scriptPath);
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      await session.initializeNewSession();
      const firstPid = Number((await readFile(pidLog, "utf8")).trim());

      const { turnId } = await session.startTurn("hang-1");
      await vi.waitFor(() => expect(hasToolCallEvent(events)).toBe(true));

      await session.interrupt();

      // interrupt() waited until the turn settled as canceled, without killing the child.
      expect(
        events.some((event) => event.type === "turn_canceled" && event.turnId === turnId),
      ).toBe(true);
      expect(asInternals<ACPSessionInternals>(session).activeForegroundTurnId).toBeNull();
      expect(() => process.kill(firstPid, 0)).not.toThrow();

      // Next prompt runs on the same child process.
      const result = await session.run("after-cancel");
      expect(result.finalText).toBe("ok:after-cancel");
      const pids = (await readFile(pidLog, "utf8")).trim().split("\n").map(Number);
      expect(pids).toEqual([firstPid]);
    } finally {
      await session.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test.each(["load", "resume"] as const)(
    "kills a hung %s-resumable ACP child after grace timeout and transparently reloads through AgentManager on the next prompt",
    async (resumeMode) => {
      const dir = await mkdtemp(path.join(tmpdir(), `paseo-acp-hung-${resumeMode}-`));
      const pidLog = path.join(dir, "pids.log");
      const methodLog = path.join(dir, "methods.jsonl");
      const scriptPath = await writeControllableAcpScript(dir, {
        pidLog,
        methodLog,
        cancelMode: "ignore",
        ignoreSigterm: true,
        resumeMode,
      });
      const logger = createTestLogger();
      const client = new ACPAgentClient({
        provider: "acp-test",
        logger,
        defaultCommand: [process.execPath, scriptPath],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: false,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        interruptGraceMs: 120,
        interruptKillGraceMs: 120,
      });
      const manager = new AgentManager({
        clients: { "acp-test": client },
        logger,
      });

      try {
        const agent = await manager.createAgent({ provider: "acp-test", cwd: dir }, undefined, {
          workspaceId: undefined,
        });
        const firstSession = manager.getAgent(agent.id)!.session!;
        const events: AgentStreamEvent[] = [];
        firstSession.subscribe((event) => events.push(event));
        const firstPid = (await readFile(pidLog, "utf8")).trim().split("\n").map(Number).at(-1)!;

        const firstRun = manager.streamAgent(agent.id, "hang-forever");
        const drainingFirst = (async () => {
          for await (const _event of firstRun) {
            // Drain stream until Stop cancels it.
          }
        })();
        await manager.waitForAgentRunStart(agent.id);
        await vi.waitFor(() => expect(hasToolCallEvent(events)).toBe(true));

        // Overlapping interrupts coalesce into a single retirement.
        const [firstCancel, secondCancel] = await Promise.all([
          manager.cancelAgentRun(agent.id),
          manager.cancelAgentRun(agent.id),
        ]);
        expect(firstCancel).toEqual({ status: "settled" });
        expect(secondCancel).toEqual({ status: "not_running" });
        await drainingFirst;

        // Hung child (which ignored SIGTERM) was SIGKILLed and retired cleanly.
        expect(() => process.kill(firstPid, 0)).toThrow();
        expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
        expect(terminalEvents(events)).toEqual([
          expect.objectContaining({ type: "turn_canceled" }),
        ]);

        // Direct reuse of the retired session signals stale so AgentManager reloads it.
        await expect(firstSession.startTurn("stale-check")).rejects.toBeInstanceOf(
          StaleProviderSessionError,
        );

        // Next prompt through AgentManager transparently reloads via session/load or session/resume.
        const result = await manager.runAgent(agent.id, "recovered");
        expect(result.finalText).toBe("ok:recovered");

        const pids = (await readFile(pidLog, "utf8")).trim().split("\n").map(Number);
        const reloadedPid = pids.at(-1)!;
        expect(reloadedPid).not.toBe(firstPid);
        const recordedMethods = await readControllableAcpLog(methodLog);
        const expectedMethod = resumeMode === "load" ? "session/load" : "session/resume";
        expect(
          recordedMethods.some(
            (entry) => entry.pid === reloadedPid && entry.method === expectedMethod,
          ),
        ).toBe(true);
      } finally {
        await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  );

  test("kills a hung non-resumable ACP child and surfaces a clear retirement error without wedging the turn", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-hung-nonresumable-"));
    const pidLog = path.join(dir, "pids.log");
    const methodLog = path.join(dir, "methods.jsonl");
    const scriptPath = await writeControllableAcpScript(dir, {
      pidLog,
      methodLog,
      cancelMode: "ignore",
      resumeMode: "none",
    });
    const session = createLiveSession(dir, scriptPath, {
      interruptGraceMs: 120,
      interruptKillGraceMs: 120,
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    try {
      await session.initializeNewSession();
      const firstPid = Number((await readFile(pidLog, "utf8")).trim());

      const { turnId } = await session.startTurn("hang-forever");
      await vi.waitFor(() => expect(hasToolCallEvent(events)).toBe(true));

      await session.interrupt();

      expect(() => process.kill(firstPid, 0)).toThrow();
      expect(asInternals<ACPSessionInternals>(session).activeForegroundTurnId).toBeNull();
      const terminals = terminalEvents(events);
      expect(terminals).toEqual([
        expect.objectContaining({ type: "turn_canceled", turnId }),
        expect.objectContaining({
          type: "turn_failed",
          error: expect.stringMatching(/does not support session resume/i),
        }),
      ]);
      expect(terminals[1]).not.toHaveProperty("turnId");

      await expect(session.startTurn("follow-up")).rejects.toThrow(
        /does not support session resume/i,
      );
    } finally {
      await session.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  test("fails only the affected session when history replay emits an oversized notification line", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-oversized-replay-"));
    const agentScript = path.join(dir, "agent.mjs");
    const pidFile = path.join(dir, "agent.pid");
    await writeFile(
      agentScript,
      `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: { loadSession: true } },
    }) + "\\n");
  } else if (msg.method === "session/load") {
    const chunk = Buffer.alloc(64 * 1024, "x").toString("utf8");
    process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"');
    for (let i = 0; i < 1025; i += 1) process.stdout.write(chunk);
    process.stdout.write('"}}}}\\n');
  }
});
`,
    );
    const session = new ACPAgentSession(
      { provider: "oversized-acp", cwd: dir },
      {
        provider: "oversized-acp",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, agentScript],
        defaultModes: [],
        capabilities: { supportsStreaming: true, supportsSessionPersistence: true },
        handle: { provider: "oversized-acp", sessionId: "s1" },
        resumePurpose: "history",
      },
    );
    try {
      await expect(session.initializeResumedSession()).rejects.toThrow(
        /Start a new thread or reduce the provider response size/,
      );
      const pid = Number(await readFile(pidFile, "utf8"));
      await vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false), { timeout: 3_000 });
    } finally {
      await session.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 15_000);

  test("fails only the prompt turn when an ACP response exceeds 64 MiB and keeps the session open", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-oversized-response-"));
    const agentScript = path.join(dir, "agent.mjs");
    await writeFile(
      agentScript,
      `
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "s1" },
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text ?? "";
    if (promptText === "oversized-response") {
      const chunk = Buffer.alloc(64 * 1024, "x").toString("utf8");
      process.stdout.write('{"jsonrpc":"2.0","id":' + JSON.stringify(msg.id) + ',"result":{"stopReason":"end_turn","extra":"');
      for (let i = 0; i < 1025; i += 1) process.stdout.write(chunk);
      process.stdout.write('"}}\\n');
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "still alive" } },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" },
      }) + "\\n");
    }
  }
});
`,
    );
    const session = new ACPAgentSession(
      { provider: "oversized-acp", cwd: dir },
      {
        provider: "oversized-acp",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, agentScript],
        defaultModes: [],
        capabilities: { supportsStreaming: true },
      },
    );
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      await session.initializeNewSession();
      const first = await session.startTurn("oversized-response");
      await vi.waitFor(
        () =>
          expect(terminalEvents(events)).toContainEqual(
            expect.objectContaining({
              type: "turn_failed",
              turnId: first.turnId,
              error: expect.stringMatching(
                /Start a new thread or reduce the provider response size/,
              ),
            }),
          ),
        { timeout: 10_000 },
      );

      const second = await session.startTurn("normal");
      await vi.waitFor(
        () =>
          expect(terminalEvents(events)).toContainEqual(
            expect.objectContaining({ type: "turn_completed", turnId: second.turnId }),
          ),
        { timeout: 5_000 },
      );
    } finally {
      await session.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 15_000);

  test("waits a full 10s default grace window before escalating a slow cancel", async () => {
    vi.useFakeTimers();
    try {
      const terminator = new FakeTerminator();
      const session = createSession({ terminateProcess: terminator.terminate });
      const child = createTerminalChildStub();
      let resolvePrompt!: (value: PromptResponse) => void;
      const cancel = vi.fn(async () => undefined);
      const internals = asInternals<
        ACPSessionInternals & {
          child: ChildProcess | null;
          connection: ReturnType<typeof fakeACPConnection>;
          agentCapabilities: { loadSession?: boolean } | null;
        }
      >(session);
      internals.child = child;
      internals.sessionId = "session-1";
      internals.agentCapabilities = { loadSession: true };
      internals.connection = fakeACPConnection({
        prompt: () =>
          new Promise<PromptResponse>((resolve) => {
            resolvePrompt = resolve;
          }),
        cancel,
      });

      await session.startTurn("slow-cancel");
      let done = false;
      const interrupting = (async () => {
        await session.interrupt();
        done = true;
      })();

      // Must NOT escalate at 3s or 9.9s (event-loop stalls need the full 10s window).
      await vi.advanceTimersByTimeAsync(3_500);
      expect(done).toBe(false);
      expect(terminator.terminated).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(6_400);
      expect(done).toBe(false);
      expect(terminator.terminated).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(200);
      await interrupting;
      expect(done).toBe(true);
      expect(terminator.terminated).toContain(child);
      resolvePrompt({ stopReason: "cancelled" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ACPAgentSession MCP tool identity", () => {
  function createMcpSession(
    toolSnapshotTransformer?: typeof transformCopilotToolSnapshot,
  ): ACPAgentSession {
    return new ACPAgentSession(
      {
        provider: "claude-acp",
        cwd: "/tmp/paseo-acp-test",
        mcpServers: { test_mcp: { type: "stdio", command: "echo-mcp" } },
      },
      {
        provider: "claude-acp",
        logger: createTestLogger(),
        defaultCommand: ["claude", "--acp"],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        toolSnapshotTransformer,
      },
    );
  }

  async function observeCall(
    session: ACPAgentSession,
    toolCall: Record<string, unknown>,
    permissionToolCall: Record<string, unknown>,
  ): Promise<AgentStreamEvent[]> {
    const events: AgentStreamEvent[] = [];
    asInternals<ACPSessionInternals>(session).sessionId = "session-1";
    session.subscribe((event) => events.push(event));
    await session.sessionUpdate({
      sessionId: "session-1",
      update: { sessionUpdate: "tool_call", toolCallId: "ping", ...toolCall },
    } as never);
    void session.requestPermission({
      sessionId: "session-1",
      toolCall: { toolCallId: "ping", ...permissionToolCall },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    } as never);
    await session.sessionUpdate({
      sessionId: "session-1",
      update: { sessionUpdate: "tool_call_update", toolCallId: "ping", status: "completed" },
    });
    return events;
  }

  function identities(events: AgentStreamEvent[]) {
    return events.flatMap((event) => {
      if (event.type === "permission_requested") return [event.request.mcp];
      if (event.type === "timeline" && event.item.type === "tool_call") return [event.item.mcp];
      return [];
    });
  }

  test.each([
    { source: "name", toolCall: { title: "Ping", name: "mcp__test_mcp__echo_ping" } },
    {
      source: "name before metadata",
      toolCall: { title: "Ping", name: "mcp__test_mcp__echo_ping", _meta: { tool_name: "other" } },
    },
    // Zed's convention for agents built before ACP had `name`.
    {
      source: "_meta",
      toolCall: { title: "Ping", _meta: { tool_name: "mcp_test_mcp_echo_ping" } },
    },
  ])("reads the server and tool from $source", async ({ toolCall }) => {
    const events = await observeCall(createMcpSession(), toolCall, { title: "Ping" });
    const mcp = { server: "test_mcp", tool: "echo_ping" };

    expect(identities(events)).toEqual([mcp, mcp, mcp]);
  });

  test("reads Copilot's `<server>-<tool>` title and keeps it for the permission", async () => {
    // Captured from Copilot CLI 1.0.121: only the first update names the server.
    const events = await observeCall(
      createMcpSession(transformCopilotToolSnapshot),
      { title: "test_mcp-echo_ping", kind: "other" },
      { title: "echo_ping", kind: "other" },
    );
    const mcp = { server: "test_mcp", tool: "echo_ping" };

    expect(identities(events)).toEqual([mcp, mcp, mcp]);
  });

  test("leaves a built-in tool without an MCP identity", async () => {
    const events = await observeCall(
      createMcpSession(transformCopilotToolSnapshot),
      { title: "test_mcp-notes.md", kind: "read" },
      { title: "test_mcp-notes.md", kind: "read" },
    );

    expect(identities(events)).toEqual([undefined, undefined, undefined]);
  });
});

describe("ACPAgentClient.resolveUsageLaunch", () => {
  test("resolves default, append, and replace command configurations with provider env", async () => {
    const defaultClient = new ACPAgentClient({
      provider: "cursor",
      logger: createTestLogger(),
      defaultCommand: ["cursor-agent", "acp"],
      runtimeSettings: { env: { CURSOR_HOME: "/tmp/cursor-default" } },
    });
    expect(await defaultClient.resolveUsageLaunch()).toMatchObject({
      command: "cursor-agent",
      args: ["acp"],
      env: expect.objectContaining({ CURSOR_HOME: "/tmp/cursor-default" }),
    });

    const appendClient = new ACPAgentClient({
      provider: "cursor",
      logger: createTestLogger(),
      defaultCommand: ["cursor-agent", "acp"],
      runtimeSettings: {
        command: { mode: "append", args: ["--profile", "work"] },
        env: { CURSOR_HOME: "/tmp/cursor-append" },
      },
    });
    expect(await appendClient.resolveUsageLaunch()).toMatchObject({
      command: "cursor-agent",
      args: ["--profile", "work", "acp"],
      env: expect.objectContaining({ CURSOR_HOME: "/tmp/cursor-append" }),
    });

    const replaceClient = new ACPAgentClient({
      provider: "cursor",
      logger: createTestLogger(),
      defaultCommand: ["cursor-agent", "acp"],
      runtimeSettings: {
        command: { mode: "replace", argv: ["/opt/bin/cursor-wrapper", "--custom"] },
        env: { CURSOR_HOME: "/tmp/cursor-replace" },
      },
    });
    expect(await replaceClient.resolveUsageLaunch()).toMatchObject({
      command: "/opt/bin/cursor-wrapper",
      args: ["--custom"],
      env: expect.objectContaining({ CURSOR_HOME: "/tmp/cursor-replace" }),
    });
  });
});

describe("ACPAgentClient catalog discovery for agents that list levels on model config options", () => {
  // Wire shape of Mistral Vibe 3.2: no `models` state, one `model` select whose options carry
  // `_meta.thinking_levels` (string ids), and one `thought_level` select for the active model.
  test("gives each model its own thinking levels from the model option's _meta.thinking_levels", async () => {
    const response: SessionStateResponse = {
      sessionId: "vibe-session",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "subq",
          options: [
            { value: "subq", name: "SubQ", _meta: { thinking_levels: ["low", "high", "max"] } },
            {
              value: "ember",
              name: "Ember",
              _meta: { thinking_levels: ["minimal", "low", "medium", "high", "xhigh", "max"] },
            },
            { value: "flash", name: "Flash", _meta: { thinking_levels: ["off", "high"] } },
          ],
        },
        {
          id: "thinking",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
            { value: "max", name: "Max" },
          ],
        },
      ],
    };
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    const agentConnection = acpAgent()
      .onRequest(methods.agent.initialize, async () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {},
      }))
      .onRequest(methods.agent.session.new, async () => response)
      .onRequest(methods.agent.session.setConfigOption, async () => {
        throw new Error("Catalog discovery must not change the selected model");
      })
      .onRequest(methods.agent.session.prompt, async () => {
        throw new Error("Catalog discovery must not send a prompt");
      })
      .onRequest(methods.agent.authenticate, async () => ({}))
      .onNotification(methods.agent.session.cancel, async () => {})
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const connection = acpClient()
      .onRequest(methods.client.session.requestPermission, async () => ({
        outcome: { outcome: "cancelled" },
      }))
      .onNotification(methods.client.session.update, async () => {})
      .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
    const initialize = await connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
    });
    class CatalogClient extends GenericACPAgentClient {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return { child: createProbeChildStub(), connection, initialize };
      }
      protected override async closeProbe(): Promise<void> {}
    }
    const client = new CatalogClient({
      logger: createTestLogger(),
      command: ["test-acp"],
      providerId: "mistral-vibe",
    });

    const catalog = await client.fetchCatalog({ scope: "workspace", cwd: "/tmp/vibe" });

    const thinkingByModel = [];
    for (const model of catalog.models) {
      thinkingByModel.push({
        id: model.id,
        thinking: model.thinkingOptions?.map((option) => option.id),
        defaultThinking: model.defaultThinkingOptionId,
      });
    }
    expect(thinkingByModel).toEqual([
      { id: "subq", thinking: ["low", "high", "max"], defaultThinking: "high" },
      {
        id: "ember",
        thinking: ["minimal", "low", "medium", "high", "xhigh", "max"],
        defaultThinking: "high",
      },
      { id: "flash", thinking: ["off", "high"], defaultThinking: "high" },
    ]);
    expect(agentConnection.signal.aborted).toBe(false);
  });
});

describe("deriveModelDefinitionsFromACP default thinking level", () => {
  test("leaves a non-active model without a default when its reasoningEfforts name none", () => {
    const models = deriveModelDefinitionsFromACP(
      "acp",
      {
        currentModelId: "active",
        availableModels: [
          { modelId: "active", name: "Active" },
          {
            modelId: "other",
            name: "Other",
            _meta: {
              reasoningEfforts: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          },
        ],
      },
      [selectConfigOption("thought_level", ["low", "high"], "high")],
    );

    expect(models.find((model) => model.id === "other")?.defaultThinkingOptionId).toBeUndefined();
  });

  test("does not default a thinking_levels model to a level it does not list", () => {
    const models = deriveModelDefinitionsFromACP(
      "acp",
      {
        currentModelId: "active",
        availableModels: [
          { modelId: "active", name: "Active" },
          { modelId: "flash", name: "Flash", _meta: { thinking_levels: ["off", "high"] } },
        ],
      },
      [selectConfigOption("thought_level", ["low", "high", "max"], "max")],
    );

    expect(models.find((model) => model.id === "flash")?.defaultThinkingOptionId).toBeUndefined();
  });
});

describe("ACPAgentClient.importSession native title preservation", () => {
  async function writeImportTitleAcpScript(
    dir: string,
    options: {
      sessionId: string;
      sessionInfoTitle?: string | null;
      firstPrompt: string;
    },
  ): Promise<string> {
    const scriptPath = path.join(dir, "acp-import-title.mjs");
    const script = `
import readline from "node:readline";

const SESSION_ID = ${JSON.stringify(options.sessionId)};
const SESSION_INFO_TITLE = ${JSON.stringify(options.sessionInfoTitle)};
const FIRST_PROMPT = ${JSON.stringify(options.firstPrompt)};

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === "session/load") {
    if (SESSION_INFO_TITLE !== undefined) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: SESSION_ID,
          update: {
            sessionUpdate: "session_info_update",
            title: SESSION_INFO_TITLE,
          },
        },
      });
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: SESSION_ID,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: FIRST_PROMPT },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: SESSION_ID,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Build is green." },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {},
    });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`;
    await writeFile(scriptPath, script, "utf8");
    return scriptPath;
  }

  test.each([
    {
      label: "preserves native title from session_info_update",
      sessionInfoTitle: "Release audit",
      expectedTitle: "Release audit",
    },
    {
      label: "trims surrounding whitespace on native title",
      sessionInfoTitle: "  Release audit  ",
      expectedTitle: "Release audit",
    },
    {
      label: "falls back to first user prompt when native title is blank",
      sessionInfoTitle: "   ",
      expectedTitle: "Check the build",
    },
    {
      label: "falls back to first user prompt when no session_info_update title is sent",
      sessionInfoTitle: undefined,
      expectedTitle: "Check the build",
    },
  ])("$label", async ({ sessionInfoTitle, expectedTitle }) => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-import-title-"));
    const sessionId = "acp-session-import-title";
    const scriptPath = await writeImportTitleAcpScript(dir, {
      sessionId,
      sessionInfoTitle,
      firstPrompt: "Check the build",
    });
    const logger = createTestLogger();
    const client = new ACPAgentClient({
      provider: "acp-test",
      logger,
      defaultCommand: [process.execPath, scriptPath],
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
      },
    });
    const storage = new AgentStorage(path.join(dir, "agents"), logger);
    const manager = new AgentManager({
      clients: { "acp-test": client },
      registry: storage,
      logger,
    });

    try {
      const imported = await manager.importProviderSession({
        provider: "acp-test",
        providerHandleId: sessionId,
        cwd: dir,
        workspaceId: "wks-acp-import-title",
        assertWorkspaceActive: async () => {},
      });
      expect((await storage.get(imported.id))?.title).toBe(expectedTitle);
    } finally {
      await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe("ACPAgentSession model-dependent thought_level overrides", () => {
  async function writeModelDependentThinkingAcpScript(dir: string): Promise<string> {
    const scriptPath = path.join(dir, "fake-model-thinking-acp.mjs");
    const script = `import { createInterface } from "node:readline";


const MODELS = {
  "reasoning-default": { levels: ["low", "medium", "high", "max"], defaultLevel: "max" },
  "rejecting": { levels: ["low", "high"], defaultLevel: "high" },
  "non-reasoning": { levels: [], defaultLevel: null },
  "narrow-reasoning": { levels: ["low", "high"], defaultLevel: "high" },
};

let currentModel = "reasoning-default";
let currentLevel = MODELS[currentModel].defaultLevel;

function buildConfigOptions() {
  const options = [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: currentModel,
      options: [...Object.keys(MODELS), "alias", "denied"].map((id) => ({ value: id, name: id })),
    },
  ];
  const spec = MODELS[currentModel];
  if (spec.levels.length > 0 && currentLevel) {
    options.push({
      type: "select",
      id: currentModel + "-effort",
      name: "Reasoning",
      category: "thought_level",
      currentValue: currentLevel,
      options: spec.levels.map((level) => ({ value: level, name: level })),
    });
  }
  return options;
}

const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/load") {
    currentLevel = MODELS[currentModel].defaultLevel;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "session-thinking-1",
        models: {
          currentModelId: currentModel,
          availableModels: ["reasoning-default", "narrow-reasoning", "denied", "legacy"].map(
            modelId => ({ modelId, name: modelId })
          ),
        },
        configOptions: buildConfigOptions(),
      },
    });
    return;
  }
  if (msg.method === "session/set_model" && msg.params.modelId === "legacy") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Legacy failed", data: { details: "model offline" } } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    const { configId, value } = msg.params ?? {};
    if (configId === "model" && value === "denied") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Model denied" } });
      return;
    }
    if (configId === "model" && (value === "alias" || Object.prototype.hasOwnProperty.call(MODELS, value))) {
      currentModel = value === "alias" ? "narrow-reasoning" : value;
      currentLevel = MODELS[currentModel].defaultLevel;
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: buildConfigOptions() } });
      return;
    }
    if (configId === currentModel + "-effort") {
      const spec = MODELS[currentModel];
      if (currentModel === "narrow-reasoning" && !spec.levels.includes(value)) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Unexpected write" } });
        return;
      }
      if (currentModel === "rejecting" || !spec.levels.includes(value)) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Invalid params" },
        });
        return;
      }
      currentLevel = value;
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: buildConfigOptions() } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32602, message: "Invalid params" },
    });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`;
    await writeFile(scriptPath, script, "utf8");
    return scriptPath;
  }

  function createModelThinkingClient(scriptPath: string, logger = createTestLogger()) {
    return new ACPAgentClient({
      provider: "acp",
      logger,
      defaultCommand: [process.execPath, scriptPath],
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
      },
    });
  }

  async function openModelSession(options?: { model: string; thinkingOptionId: string }) {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-switch-"));
    onTestFinished(() =>
      rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    );
    const client = createModelThinkingClient(await writeModelDependentThinkingAcpScript(dir));
    const session = await client.createSession({ provider: "acp", cwd: dir, ...options });
    onTestFinished(() => session.close());
    return session;
  }

  test("resumes a model without a thinking selector after saving a startup level", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-resume-"));
    onTestFinished(() =>
      rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    );
    const client = createModelThinkingClient(await writeModelDependentThinkingAcpScript(dir));
    const session = await client.createSession({
      provider: "acp",
      cwd: dir,
      model: "non-reasoning",
      thinkingOptionId: "medium",
    });
    const handle = session.describePersistence()!;
    await session.close();

    const resumed = await client.resumeSession(handle);
    onTestFinished(() => resumed.close());
    await expect(resumed.getRuntimeInfo()).resolves.toMatchObject({
      model: "non-reasoning",
      thinkingOptionId: null,
    });
  });

  test("uses the active model's effort selector and publishes its removal", async () => {
    const session = await openModelSession();
    await session.setModel!("narrow-reasoning");
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      model: "narrow-reasoning",
      thinkingOptionId: "high",
    });
    await session.setThinkingOption!("low");
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({ thinkingOptionId: "low" });

    const levels: Array<string | null> = [];
    session.subscribe((event) => {
      if (event.type === "thinking_option_changed") levels.push(event.thinkingOptionId);
    });
    await session.setModel!("non-reasoning");
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      model: "non-reasoning",
      thinkingOptionId: null,
    });
    expect(levels).toEqual([null]);
  });

  test.each([
    ["denied", /Model denied/i],
    ["legacy", /Legacy failed: model offline/],
  ] as const)("surfaces the selected model write error for %s", async (model, error) => {
    const session = await openModelSession();
    await expect(session.setModel!(model)).rejects.toThrow(error);
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({ model: "reasoning-default" });
  });

  test.each(["low", "max"])(
    "clears requested level %s on startup without a thinking selector",
    async (thinkingOptionId) => {
      const session = await openModelSession({ model: "non-reasoning", thinkingOptionId });
      await expect(session.getRuntimeInfo()).resolves.toMatchObject({
        model: "non-reasoning",
        thinkingOptionId: null,
      });
    },
  );

  test.each([
    ["low", "narrow-reasoning", "low"],
    ["medium", "narrow-reasoning", "high"],
    ["max", "narrow-reasoning", "high"],
    ["medium", "alias", "high"],
  ])(
    "starts with requested level %s on %s and reports %s",
    async (thinkingOptionId, model, expected) => {
      const session = await openModelSession({ model, thinkingOptionId });
      await expect(session.getRuntimeInfo()).resolves.toMatchObject({
        model: "narrow-reasoning",
        thinkingOptionId: expected,
      });
    },
  );

  test.each([
    ["reasoning-default", "bogus"],
    ["unknown", "bogus"],
    ["rejecting", "low"],
  ])(
    "fails startup when %s returns Invalid params for thinking level %s",
    async (model, thinkingOptionId) => {
      await expect(openModelSession({ model, thinkingOptionId })).rejects.toThrow(
        /Invalid params/i,
      );
    },
  );
});

describe("ACPAgentSession.readTextFile", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "paseo-acp-read-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  function referenceRead(raw: string, line?: number | null, limit?: number | null): string {
    if (!line && !limit) return raw;
    const lines = raw.split(/\r?\n/);
    const start = Math.max((line ?? 1) - 1, 0);
    const end = limit ? start + limit : undefined;
    return lines.slice(start, end).join("\n");
  }

  test("matches split(/\\r?\\n/) across CRLF and multi-byte UTF-8 64 KiB chunk boundaries", async () => {
    const session = createSession();
    const chunkSize = 64 * 1024;
    // Place \r at byte 65535 and \n at byte 65536 (exact 64 KiB chunk boundary).
    const crlfBoundary = `${"a".repeat(chunkSize - 1)}\r\nline-after-crlf\r\nthird-line\n`;
    // Place a 4-byte UTF-8 emoji straddling byte 65536 (2 bytes before, 2 bytes after).
    const utf8Boundary = `${"b".repeat(chunkSize - 2)}🚀\nnext-utf8-line\r\nlast-line`;
    const trickyControls = "first\r\rsecond\r\n\r\nthird\r\r\nfourth\n";

    const cases = [
      { name: "crlf-boundary", raw: crlfBoundary },
      { name: "utf8-boundary", raw: utf8Boundary },
      { name: "tricky-controls", raw: trickyControls },
      { name: "empty", raw: "" },
      { name: "trailing-nl", raw: "one\ntwo\n" },
    ];

    const windows: Array<{ line?: number; limit?: number }> = [
      {},
      { line: 1, limit: 1 },
      { line: 1, limit: 2 },
      { line: 1, limit: 3 },
      { line: 2, limit: 1 },
      { line: 2, limit: 5 },
      { line: 3, limit: 2 },
      { line: 10, limit: 2 },
      { line: 0, limit: 2 },
      { line: 2 },
      { line: 1, limit: 0 },
      { line: 1, limit: -1 },
    ];

    for (const { name, raw } of cases) {
      const filePath = path.join(tempDir, `${name}.txt`);
      await writeFile(filePath, raw, "utf8");
      for (const win of windows) {
        const actual = await session.readTextFile({ path: filePath, ...win });
        expect(actual).toEqual({ content: referenceRead(raw, win.line, win.limit) });
      }
    }
  });
});

const SDK_2_PARITY_AGENT = `
import { createInterface } from "node:readline";

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const setModelCalls = [];

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      id: msg.id,
      result: {
        sessionId: "s-sdk-2",
        models: {
          currentModelId: "m-a",
          availableModels: [
            { modelId: "m-a", name: "Model A" },
            { modelId: "m-b", name: "Model B" },
          ],
        },
        configOptions: [],
      },
    });
    return;
  }
  if (msg.method === "session/set_model") {
    setModelCalls.push(msg.params);
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg-1",
          content: { type: "text", text: "first" },
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "vendor/custom_progress", step: 1 },
      },
    });
    send({
      method: "_kiro.dev/commands/available",
      params: {
        sessionId,
        commands: [{ name: "/alpha", description: "Alpha" }],
      },
    });
    send({ method: "quota/status_update", params: { sessionId, remaining: 9 } });
    send({ method: "_auth/status_update", params: { state: "authenticated" } });
    send({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "vendor/another_update", step: 2 },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg-2",
          content: { type: "text", text: "second" },
        },
      },
    });
    send({
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 12, outputTokens: 34, cachedReadTokens: 5 },
      },
    });
    return;
  }
  if (msg.method === "test/read_set_model_calls") {
    send({ id: msg.id, result: setModelCalls });
  }
});
`;

describe("ACP SDK 2.16.1 parity", () => {
  test("preserves FIFO order for unknown session/update variants, handles unknown notifications, reads runtime usage, and supports session/set_model with zero console.error", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-sdk2-parity-"));
    const scriptPath = path.join(dir, "agent.mjs");
    await writeFile(scriptPath, SDK_2_PARITY_AGENT, "utf8");

    const logger = createTestLogger();
    const rawEventTags: string[] = [];
    const extMethods: string[] = [];
    const childLogger = {
      child: () => childLogger,
      trace: (obj: unknown, msg?: string) => {
        if (msg === "provider.acp.raw_event" && obj && typeof obj === "object") {
          const rawEvent = (obj as { rawEvent?: { update?: { sessionUpdate?: unknown } } })
            .rawEvent;
          if (typeof rawEvent?.update?.sessionUpdate === "string") {
            rawEventTags.push(rawEvent.update.sessionUpdate);
          }
        }
        if (msg === "provider.acp.extension_notification" && obj && typeof obj === "object") {
          const method = (obj as { method?: unknown }).method;
          if (typeof method === "string") extMethods.push(method);
        }
      },
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    };
    vi.spyOn(logger, "child").mockReturnValue(asInternals<typeof logger>(childLogger));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const session = new ACPAgentSession(
      { provider: "sdk2-test", cwd: dir },
      {
        provider: "sdk2-test",
        logger,
        defaultCommand: [process.execPath, scriptPath],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        extensionCommandsParser: parseKiroExtensionCommands,
      },
    );

    try {
      await session.initializeNewSession();
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      const result = await session.run("go");
      expect(result.finalText).toBe("firstsecond");

      // Strict FIFO order across known and unknown session/update frames.
      expect(rawEventTags).toEqual([
        "agent_message_chunk",
        "vendor/custom_progress",
        "vendor/another_update",
        "agent_message_chunk",
      ]);

      // Runtime PromptResponse.usage is still read despite omission from SDK 2.x TS types.
      expect(terminalEvents(events)).toEqual([
        expect.objectContaining({
          type: "turn_completed",
          usage: {
            inputTokens: 12,
            outputTokens: 34,
            cachedInputTokens: 5,
          },
        }),
      ]);

      // Unknown top-level notifications reach extNotification cleanly.
      expect(extMethods).toEqual([
        "_kiro.dev/commands/available",
        "quota/status_update",
        "_auth/status_update",
      ]);
      expect(await session.listCommands()).toEqual([
        { name: "alpha", description: "Alpha", argumentHint: "", kind: "command" },
      ]);

      // Raw session/set_model fallback works identically.
      await expect(session.setModel("m-b")).resolves.toEqual({ model: "m-b" });
      await expect(session.getRuntimeInfo()).resolves.toMatchObject({ model: "m-b" });
      const connection = asInternals<{ connection: ClientConnection }>(session).connection;
      await expect(connection.agent.request("test/read_set_model_calls", {})).resolves.toEqual([
        { sessionId: "s-sdk-2", modelId: "m-b" },
      ]);

      // Zero SDK validation error logs.
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
      await session.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("ignores malformed legacy models and usage fields at the wire boundary", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-sdk2-malformed-"));
    const scriptPath = path.join(dir, "agent.mjs");
    await writeFile(
      scriptPath,
      `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let promptCount = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      id: msg.id,
      result: {
        sessionId: "s-malformed",
        models: { currentModelId: "m-a", availableModels: "not-an-array" },
        configOptions: [],
      },
    });
    return;
  }
  if (msg.method === "session/prompt") {
    promptCount += 1;
    send({
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage:
          promptCount === 1
            ? { inputTokens: "12", outputTokens: 34, cachedReadTokens: "bad" }
            : { inputTokens: "12", outputTokens: null, cachedReadTokens: "bad" },
      },
    });
  }
});
`,
      "utf8",
    );

    const session = new ACPAgentSession(
      { provider: "sdk2-malformed", cwd: dir },
      {
        provider: "sdk2-malformed",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, scriptPath],
        defaultModes: [],
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
      },
    );

    try {
      await session.initializeNewSession();
      await expect(session.getRuntimeInfo()).resolves.toMatchObject({ model: null });
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      await session.run("first");
      expect(terminalEvents(events)[0]).toMatchObject({
        type: "turn_completed",
        usage: { inputTokens: undefined, outputTokens: 34, cachedInputTokens: undefined },
      });

      await session.run("second");
      expect(terminalEvents(events)[1]).toMatchObject({
        type: "turn_completed",
        usage: { inputTokens: undefined, outputTokens: undefined, cachedInputTokens: undefined },
      });
    } finally {
      await session.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("ACP permission session ownership and post-prompt lifecycle", () => {
  test("verifies live stdio ACP permission ownership, bidirectional tool completion isolation, post-prompt updates, idle session/cancel, and wire $/cancel_request", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-perm-ownership-"));
    const scriptPath = path.join(dir, "perm-ownership-acp.mjs");
    const logPath = path.join(dir, "wire.jsonl");
    await writeFile(
      scriptPath,
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (entry) => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(entry) + "\\n");
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let activePromptId = null;

const askPermission = (id, sessionId, toolCallId, title) =>
  write({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId, title, status: "pending" },
      options: [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    },
  });

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "parent-session" } });
    return;
  }
  if (msg.method === "session/cancel") {
    log({ kind: "cancel", sessionId: msg.params?.sessionId ?? null });
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      write({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text === "complete-first") {
      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "post-prompt reply" },
            },
          },
        });
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "parent-session",
            update: { sessionUpdate: "usage_update", used: 1200, size: 10000 },
          },
        });
      }, 20);
      return;
    }
    if (text === "collision-turn") {
      activePromptId = msg.id;
      askPermission("perm-parent-1", "parent-session", "call_001", "Parent tool 1");
      askPermission("perm-child-1", "child-session", "call_001", "Child tool 1");
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "child-session",
            update: { sessionUpdate: "tool_call_update", toolCallId: "call_001", status: "completed" },
          },
        });
      }, 30);
      return;
    }
    if (text === "parent-complete") {
      activePromptId = msg.id;
      askPermission("perm-parent-2", "parent-session", "call_002", "Parent tool 2");
      askPermission("perm-child-2", "child-session", "call_002", "Child tool 2");
      setTimeout(() => {
        write({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "parent-session",
            update: { sessionUpdate: "tool_call_update", toolCallId: "call_002", status: "completed" },
          },
        });
      }, 30);
      return;
    }
    if (text === "cancel-child-wire") {
      write({
        jsonrpc: "2.0",
        method: "$/cancel_request",
        params: { requestId: "perm-child-2" },
      });
      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (!msg.method && msg.id !== undefined) {
    log({ kind: "response", id: msg.id, result: msg.result });
  }
});
`,
      "utf8",
    );

    const session = new ACPAgentSession(
      { provider: "generic-acp", cwd: dir },
      {
        provider: "generic-acp",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, scriptPath],
        defaultModes: [],
        waitForInitialCommands: false,
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: false,
          supportsDynamicModes: false,
          supportsMcpServers: false,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
      },
    );
    const readLog = async () => {
      const content = await readFile(logPath, "utf8").catch(() => "");
      return content
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as { kind: string; id?: string; sessionId?: string; result?: unknown },
        );
    };
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    const hasTurnCompleted = () => events.some((event) => event.type === "turn_completed");
    const pendingPermissionIds = () => session.getPendingPermissions().map((request) => request.id);

    try {
      await session.initializeNewSession();

      // 1. Complete a real prompt, then verify post-prompt parent message + usage arrive.
      await session.startTurn("complete-first");
      await vi.waitFor(() => {
        expect(hasTurnCompleted()).toBe(true);
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "timeline",
            turnId: undefined,
            item: expect.objectContaining({ type: "assistant_message", text: "post-prompt reply" }),
          }),
        );
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "usage_updated",
            turnId: undefined,
            usage: expect.objectContaining({
              contextWindowUsedTokens: 1200,
              contextWindowMaxTokens: 10000,
            }),
          }),
        );
      });

      // 2. Idle interrupt after a completed prompt still sends session/cancel on the wire.
      await session.interrupt();
      await expect
        .poll(readLog, { timeout: 10_000 })
        .toContainEqual({ kind: "cancel", sessionId: "parent-session" });

      // 3. Child tool completion withdraws only the child approval while parent approval stays open.
      await session.startTurn("collision-turn");
      await vi.waitFor(async () => {
        expect(await readLog()).toContainEqual({
          kind: "response",
          id: "perm-child-1",
          result: { outcome: { outcome: "cancelled" } },
        });
      });
      const parentOne = session.getPendingPermissions();
      expect(parentOne.map((request) => request.title)).toEqual(["Parent tool 1"]);
      const parentOneId = parentOne[0]?.id;
      expect(parentOneId).toBeDefined();
      const parentOneReq = events.find(
        (event): event is Extract<AgentStreamEvent, { type: "permission_requested" }> =>
          event.type === "permission_requested" && event.request.id === parentOneId,
      );
      const childOneReq = events.find(
        (event): event is Extract<AgentStreamEvent, { type: "permission_requested" }> =>
          event.type === "permission_requested" && event.request.title === "Child tool 1",
      );
      if (!parentOneReq || !childOneReq) {
        throw new Error("Expected both parent and child permission_requested events");
      }
      expect(parentOneReq.turnId).toBeDefined();
      expect(childOneReq.turnId).toBeUndefined();

      await session.interrupt();
      await vi.waitFor(() => expect(session.getPendingPermissions()).toEqual([]));
      await expect.poll(readLog, { timeout: 10_000 }).toContainEqual({
        kind: "response",
        id: "perm-parent-1",
        result: { outcome: { outcome: "cancelled" } },
      });

      // 4. Parent tool completion and interrupt leave child approval open; wire $/cancel_request withdraws it.
      await session.startTurn("parent-complete");
      await vi.waitFor(async () => {
        expect(await readLog()).toContainEqual({
          kind: "response",
          id: "perm-parent-2",
          result: { outcome: { outcome: "cancelled" } },
        });
      });
      const childTwo = session.getPendingPermissions();
      expect(childTwo.map((request) => request.title)).toEqual(["Child tool 2"]);
      const childTwoId = childTwo[0]?.id;
      expect(childTwoId).toBeDefined();
      await session.interrupt();
      await vi.waitFor(() => {
        expect(pendingPermissionIds()).toEqual([childTwoId]);
      });

      await session.startTurn("cancel-child-wire");
      await vi.waitFor(() => expect(session.getPendingPermissions()).toEqual([]));
      await expect.poll(readLog, { timeout: 10_000 }).toContainEqual({
        kind: "response",
        id: "perm-child-2",
        result: { outcome: { outcome: "cancelled" } },
      });
    } finally {
      await session.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  // On Windows Node 22, closing child stdout (end, destroy, fs.closeSync(1), or _handle.close)
  // does not deliver pipe EOF to the parent until the child process exits.
  test.skipIf(process.platform === "win32")(
    "clears a pending child approval on stdout EOF even before subprocess exit",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "paseo-acp-eof-child-"));
      const scriptPath = path.join(dir, "eof-child-acp.mjs");
      await writeFile(
        scriptPath,
        `
import { createInterface } from "node:readline";
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "parent-session" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text === "end-stdout") {
      write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      process.stdout.end();
      setInterval(() => {}, 1000);
      return;
    }
    write({
      jsonrpc: "2.0",
      id: "child-eof-perm",
      method: "session/request_permission",
      params: {
        sessionId: "child-session",
        toolCall: { toolCallId: "eof-call", title: "Child EOF", status: "pending" },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
      },
    });
    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
        "utf8",
      );
      const session = new ACPAgentSession(
        { provider: "generic-acp", cwd: dir },
        {
          provider: "generic-acp",
          logger: createTestLogger(),
          defaultCommand: [process.execPath, scriptPath],
          defaultModes: [],
          waitForInitialCommands: false,
          capabilities: {
            supportsStreaming: true,
            supportsSessionPersistence: false,
            supportsDynamicModes: false,
            supportsMcpServers: false,
            supportsReasoningStream: true,
            supportsToolInvocations: true,
          },
        },
      );
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      try {
        await session.initializeNewSession();
        const { turnId: firstTurnId } = await session.startTurn("trigger-eof");
        const firstTurnCompleted = () =>
          events.some((event) => event.type === "turn_completed" && event.turnId === firstTurnId);
        await vi.waitFor(() => {
          expect(firstTurnCompleted()).toBe(true);
          expect(session.getPendingPermissions()).toHaveLength(1);
        });
        await session.startTurn("end-stdout");
        await vi.waitFor(() => expect(session.getPendingPermissions()).toEqual([]));
        expect(events).toContainEqual(expect.objectContaining({ type: "permission_resolved" }));
      } finally {
        await session.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    15_000,
  );
});
