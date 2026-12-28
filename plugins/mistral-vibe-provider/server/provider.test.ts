import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMistralVibeProvider } from "./provider.js";

const directories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

interface FakeVibeScriptOptions {
  sessionId?: string;
  versionOutput?: string;
  authStatus?: {
    authenticated: boolean;
    authState?: string;
    signOutAvailable?: boolean;
    customDomain?: string | null;
    customDomainLocked?: boolean;
    configError?: string | null;
  };
  sessionNewError?: { code: number; message: string; data?: unknown };
  /** Fail `--version` with no output, as a broken install does. */
  failVersion?: boolean;
  /** Exit when launched as an ACP agent, after `--version` has answered. */
  exitOnStartup?: boolean;
  pauseOn?: "initialize" | "_auth/status";
  modes?: unknown;
  configOptions?: unknown;
  logRequests?: boolean;
  onSessionNewBody?: string;
  onPromptBody?: string;
}

function createFakeVibeScript(options: FakeVibeScriptOptions = {}): string {
  const sessionId = options.sessionId ?? "vibe-session-1";
  const versionOutput = options.versionOutput ?? "vibe-acp 3.2.7";
  const authStatus = options.authStatus ?? {
    authenticated: true,
    authState: "process_env",
    signOutAvailable: false,
    customDomain: null,
    customDomainLocked: false,
    configError: null,
  };
  return `
    if (process.argv.includes("--version")) {
      if (${JSON.stringify(Boolean(options.failVersion))}) process.exit(1);
      process.stdout.write(${JSON.stringify(versionOutput)} + "\\n");
      process.exit(0);
    }
    if (${JSON.stringify(Boolean(options.exitOnStartup))}) process.exit(0);
    const fs = require("node:fs");
    const path = require("node:path");
    const { createInterface } = require("node:readline");
    const logFile = path.join(__dirname, "capture.ndjson");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    const modes = ${JSON.stringify(options.modes ?? null)};
    const configOptions = ${JSON.stringify(options.configOptions ?? [])};
    const sessionNewError = ${JSON.stringify(options.sessionNewError ?? null)};
    createInterface({ input: process.stdin }).on("line", async (line) => {
      const message = JSON.parse(line);
      if (${JSON.stringify(Boolean(options.logRequests))}) {
        fs.appendFileSync(logFile, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
      }
      if (message.method === ${JSON.stringify(options.pauseOn)}) {
        process.stdin.once("end", () => process.exit(0));
        fs.writeFileSync(path.join(__dirname, "pid"), String(process.pid));
        while (!fs.existsSync(path.join(__dirname, "resume"))) {
          if (!fs.existsSync(__dirname)) process.exit(0);
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      if (message.method === "initialize") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params.protocolVersion,
            agentCapabilities: { loadSession: true },
          },
        });
      } else if (message.method === "_auth/status") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: ${JSON.stringify(authStatus)},
        });
      } else if (message.method === "session/new") {
        if (sessionNewError) {
          send({ jsonrpc: "2.0", id: message.id, error: sessionNewError });
          return;
        }
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { sessionId: ${JSON.stringify(sessionId)}, modes, configOptions },
        });
        ${options.onSessionNewBody ?? 'send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "' + sessionId + '", update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });'}
      } else if (message.method === "session/prompt") {
        const sessionId = message.params.sessionId;
        ${options.onPromptBody ?? 'send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });'}
      } else if (message.method === "session/set_config_option") {
        throw new Error("Unexpected session/set_config_option during discovery");
      } else if (message.method === "session/close") {
        send({ jsonrpc: "2.0", id: message.id, result: {} });
      }
    });
  `;
}

async function launchAgent(source: string): Promise<{
  directory: string;
  launch: ProviderLaunch;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-mistral-vibe-acp-"));
  directories.push(directory);
  const executable = path.join(directory, "vibe-acp.cjs");
  await writeFile(executable, source);
  return {
    directory,
    launch: {
      command: process.execPath,
      args: [executable],
      env: {},
    },
  };
}

function isCatalogEvent(
  event: ProviderEvent,
): event is Extract<ProviderEvent, { type: "catalog" }> {
  return event.type === "catalog";
}

function isSessionOpened(event: ProviderEvent): boolean {
  return event.type === "session.opened";
}

function isSessionReady(event: ProviderEvent): boolean {
  return event.type === "session.ready";
}

function isTurnCompleted(event: ProviderEvent): boolean {
  return event.type === "session.turn" && event.state === "completed";
}

function findFailedRequest(
  events: readonly ProviderEvent[],
  requestId: string,
): Extract<ProviderEvent, { type: "request.failed" }> | undefined {
  return events.find(
    (event): event is Extract<ProviderEvent, { type: "request.failed" }> =>
      event.type === "request.failed" && event.requestId === requestId,
  );
}

describe("createMistralVibeProvider", () => {
  it("registers default-on mistral-vibe provider with vibe-acp command and on_demand catalog", () => {
    const provider = createMistralVibeProvider();
    expect(provider.id).toBe("mistral-vibe");
    expect(provider.label).toBe("Mistral Vibe");
    expect(provider.command).toEqual(["vibe-acp"]);
    expect(provider.catalogRefresh).toBe("on_demand");
    expect(provider.requiresConfiguration).toBeUndefined();
    expect(provider.launchWrap).toBe(true);
  });

  it("folds mode metadata into the catalog cache key", async () => {
    const { launch } = await launchAgent("");
    const options = { scope: "global" as const, force: false, launch };
    const bare = runAcpProvider({
      id: "mistral-vibe",
      label: "Mistral Vibe",
      command: ["vibe-acp"],
    });
    const baseKey = await bare.getCatalogCacheKey!(options);
    const key = await createMistralVibeProvider().getCatalogCacheKey!(options);
    expect(key).toBeDefined();
    expect(key).not.toBe(baseKey);
    expect(await createMistralVibeProvider().getCatalogCacheKey!(options)).toBe(key);
  });

  it("decorates modes, reads _meta.thinking_levels without cycling models, waits for initial commands, and advertises elicitation", async () => {
    const modes = {
      currentModeId: "accept-edits",
      availableModes: [
        { id: "ask", name: "Ask", description: "Ask before running tools" },
        { id: "accept-edits", name: "Accept Edits", description: "Approve file edits" },
        { id: "smart-approve", name: "Smart Approve", description: "Classifier approval" },
        { id: "auto-approve", name: "Auto Approve", description: "Approve all tools" },
      ],
    };
    const configOptions = [
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "accept-edits",
        options: modes.availableModes.map((mode) => ({
          value: mode.id,
          name: mode.name,
          description: mode.description,
        })),
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "devstral-2",
        options: [
          {
            value: "devstral-2",
            name: "Devstral 2",
            description: "mistralai/devstral-2",
            _meta: { thinking_levels: ["low", "high", "max"] },
          },
          {
            value: "devstral-small",
            name: "Devstral Small",
            description: "mistralai/devstral-small",
            _meta: { thinking_levels: ["off", "high"] },
          },
          {
            value: "non-thinking",
            name: "Plain",
            _meta: { thinking_levels: [] },
          },
        ],
      },
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "max",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ];
    const { directory, launch } = await launchAgent(
      createFakeVibeScript({
        sessionId: "vibe-session-1",
        modes,
        configOptions,
        logRequests: true,
        onSessionNewBody: `
          const commandsGate = path.join(__dirname, "release-commands.flag");
          const gateTimer = setInterval(() => {
            if (!fs.existsSync(commandsGate)) return;
            clearInterval(gateTimer);
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "vibe-session-1",
                update: {
                  sessionUpdate: "available_commands_update",
                  availableCommands: [
                    { name: "compact", description: "Compact conversation" },
                    { name: "help", description: "Show help" },
                    { name: "my-custom-skill", description: "Run custom skill" },
                  ],
                },
              },
            });
          }, 10);
        `,
      }),
    );

    const provider = createMistralVibeProvider({ initialCommandsTimeoutMs: 10_000 });
    const connection = await provider.connect({
      launch: { ...launch, env: { ...launch.env } },
      versions: [1],
      capabilities: ["prompt.message", "prompt.command", "session.configure", "permission"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send({ type: "catalog", requestId: "catalog-1", cwd: directory });
      await expect.poll(() => events.find(isCatalogEvent), { timeout: 5_000 }).toBeDefined();
      const catalogEvent = events.find(isCatalogEvent)!;

      expect(catalogEvent.catalog.modes).toEqual([
        {
          id: "ask",
          label: "Ask",
          description: "Ask before running tools",
          permissionTier: "safe",
          colorTier: "safe",
          icon: "Shield",
        },
        {
          id: "accept-edits",
          label: "Accept Edits",
          description: "Approve file edits",
          permissionTier: "moderate",
          colorTier: "moderate",
          icon: "ShieldPlus",
        },
        {
          id: "smart-approve",
          label: "Smart Approve",
          description: "Classifier approval",
          permissionTier: "moderate",
          colorTier: "moderate",
          icon: "ShieldCheck",
        },
        {
          id: "auto-approve",
          label: "Auto Approve",
          description: "Approve all tools",
          permissionTier: "dangerous",
          colorTier: "dangerous",
          isUnattended: true,
          icon: "ShieldOff",
        },
      ]);

      expect(catalogEvent.catalog.models).toEqual([
        {
          id: "devstral-2",
          label: "Devstral 2",
          description: "mistralai/devstral-2",
          metadata: { thinking_levels: ["low", "high", "max"] },
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
            { id: "max", label: "Max", isDefault: true },
          ],
          defaultThinkingOptionId: "max",
        },
        {
          id: "devstral-small",
          label: "Devstral Small",
          description: "mistralai/devstral-small",
          metadata: { thinking_levels: ["off", "high"] },
          thinkingOptions: [
            { id: "off", label: "Off" },
            { id: "high", label: "High" },
          ],
          defaultThinkingOptionId: undefined,
        },
        {
          id: "non-thinking",
          label: "Plain",
          metadata: { thinking_levels: [] },
          thinkingOptions: [],
          defaultThinkingOptionId: undefined,
        },
      ]);

      await connection.send({
        type: "session.open",
        requestId: "open-1",
        sessionId: "paseo-vibe-1",
        config: {
          cwd: directory,
          env: {},
          mcpServers: {},
          settings: {},
          persist: false,
        },
        history: "skip",
      });
      await expect.poll(() => events.some(isSessionOpened), { timeout: 5_000 }).toBe(true);
      expect(events.some(isSessionReady)).toBe(false);
      await writeFile(path.join(directory, "release-commands.flag"), "");
      await expect.poll(() => events.some(isSessionReady), { timeout: 5_000 }).toBe(true);

      const commandsIndex = events.findIndex((event) => event.type === "session.commands");
      const readyIndex = events.findIndex((event) => event.type === "session.ready");
      expect(commandsIndex).toBeGreaterThanOrEqual(0);
      expect(readyIndex).toBeGreaterThan(commandsIndex);

      const commandsEvent = events[commandsIndex];
      if (!commandsEvent || commandsEvent.type !== "session.commands") {
        throw new Error("Expected session.commands event");
      }
      expect(commandsEvent.commands).toEqual([
        { name: "compact", description: "Compact conversation", kind: "command" },
        { name: "help", description: "Show help", kind: "command" },
        { name: "my-custom-skill", description: "Run custom skill", kind: "skill" },
      ]);

      const captured = (await readFile(path.join(directory, "capture.ndjson"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method: string; params?: Record<string, unknown> });

      const initCall = captured.find((entry) => entry.method === "initialize");
      expect(initCall?.params?.clientCapabilities).toMatchObject({
        elicitation: { form: {} },
      });
      expect(captured.some((entry) => entry.method === "session/set_config_option")).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("accumulates appended shell output chunks from vibe-acp without dropping earlier output", async () => {
    const { directory, launch } = await launchAgent(
      createFakeVibeScript({
        sessionId: "vibe-shell-1",
        modes: {
          currentModeId: "auto-approve",
          availableModes: [{ id: "auto-approve", name: "Auto Approve" }],
        },
        onPromptBody: `
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "bash-1",
                title: "bash",
                kind: "execute",
                status: "in_progress",
                rawInput: { command: "printf 'line1\\n'; sleep 0.2; printf 'line2\\n'" },
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "bash-1",
                kind: "execute",
                status: "in_progress",
                content: [{ type: "content", content: { type: "text", text: "line1\\n" } }],
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "bash-1",
                kind: "execute",
                status: "in_progress",
                content: [{ type: "content", content: { type: "text", text: "line2\\n" } }],
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "bash-1",
                kind: "execute",
                status: "in_progress",
                // Non-content status/title update must not duplicate the last chunk.
                title: "Running bash",
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "bash-1",
                kind: "execute",
                status: "completed",
                content: null,
                rawOutput: {
                  stdout: "final transcript\\n",
                  stderr: "",
                  output: "final transcript\\n",
                  truncated: false,
                },
              },
            },
          });
          send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
        `,
      }),
    );

    const provider = createMistralVibeProvider();
    const connection = await provider.connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send({
        type: "session.open",
        requestId: "open-shell",
        sessionId: "paseo-shell-1",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
        history: "skip",
      });
      await expect.poll(() => events.some(isSessionReady), { timeout: 5_000 }).toBe(true);

      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-shell-1",
        prompt: {
          clientMessageId: "msg-1",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run shell" }] },
        },
      });
      await expect.poll(() => events.some(isTurnCompleted), { timeout: 5_000 }).toBe(true);

      const shellOutputs = events
        .filter(
          (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
            event.type === "timeline.item" &&
            event.item.type === "tool_call" &&
            event.item.callId === "bash-1" &&
            event.item.detail.type === "shell",
        )
        .map((event) => ({
          status: event.item.type === "tool_call" ? event.item.status : undefined,
          output:
            event.item.type === "tool_call" && event.item.detail.type === "shell"
              ? event.item.detail.output
              : undefined,
        }));

      expect(shellOutputs).toEqual([
        { status: "running", output: undefined },
        { status: "running", output: "line1\n" },
        { status: "running", output: "line1\nline2\n" },
        { status: "running", output: "line1\nline2\n" },
        { status: "completed", output: "final transcript\n" },
      ]);
    } finally {
      await connection.close();
    }
  });

  it("exposes docsUrl and inspects installed, outdated, and missing binaries", async () => {
    const provider = createMistralVibeProvider();
    expect(provider.docsUrl).toBe("https://paseo.sh/docs/providers/mistral-vibe");
    expect(provider.installation?.installUrl).toBe(
      "https://docs.mistral.ai/mistral-vibe/introduction/install",
    );

    const { signal } = new AbortController();
    const { launch: currentLaunch } = await launchAgent(
      createFakeVibeScript({ versionOutput: "vibe-acp 3.2.7" }),
    );
    await expect(
      provider.installation!.inspect!({ launch: { ...currentLaunch, resolved: true }, signal }),
    ).resolves.toEqual({ status: "installed", version: "3.2.7" });

    const { launch: oldLaunch } = await launchAgent(
      createFakeVibeScript({ versionOutput: "vibe-acp 2.9.3" }),
    );
    await expect(
      provider.installation!.inspect!({ launch: { ...oldLaunch, resolved: true }, signal }),
    ).resolves.toEqual({ status: "installed", version: "2.9.3" });

    await expect(
      provider.installation!.inspect!({
        launch: { command: "vibe-acp", args: [], env: {}, resolved: false },
        signal,
      }),
    ).resolves.toEqual({ status: "not_installed" });
  });

  it("tells the user how to install Mistral Vibe when the binary is missing", async () => {
    const missing = await createMistralVibeProvider().status!({});
    expect(missing.available).toBe(false);
    expect(missing.diagnostic).toContain("3.2.5");
    expect(missing.diagnostic).toContain("https://mistral.ai/vibe/install.sh");
    expect(missing.diagnostic).toContain("uv tool install mistral-vibe");
    expect(missing.diagnostic).toContain("brew install mistral-vibe");
    expect(missing.diagnostic).toContain("~/.local/bin");
  });

  it("tells the user to upgrade when the installed release is older than 3.2.5", async () => {
    const { launch } = await launchAgent(createFakeVibeScript({ versionOutput: "vibe-acp 2.9.3" }));
    const outdated = await createMistralVibeProvider().status!({ launch });
    expect(outdated.available).toBe(false);
    expect(outdated.diagnostic).toContain("2.9.3");
    expect(outdated.diagnostic).toContain("3.2.5");
  });

  it("tells a signed-out user to run vibe --setup", async () => {
    const { launch } = await launchAgent(
      createFakeVibeScript({
        versionOutput: "vibe-acp 3.2.7",
        authStatus: { authenticated: false, authState: "signed_out" },
      }),
    );
    const signedOut = await createMistralVibeProvider().status!({ launch });
    expect(signedOut.available).toBe(false);
    expect(signedOut.diagnostic).toContain("vibe --setup");
    expect(signedOut.diagnostic).toContain("MISTRAL_API_KEY");
    expect(signedOut.diagnostic).toContain("~/.vibe/config.toml");
  });

  it("reports a Vibe config error", async () => {
    const { launch } = await launchAgent(
      createFakeVibeScript({
        versionOutput: "vibe-acp 3.2.7",
        authStatus: {
          authenticated: false,
          authState: "signed_out",
          configError: "Invalid config.toml",
        },
      }),
    );
    const configError = await createMistralVibeProvider().status!({ launch });
    expect(configError.available).toBe(false);
    expect(configError.diagnostic).toContain("Invalid config.toml");
  });

  it("reports a signed-in user as ready", async () => {
    const { launch } = await launchAgent(
      createFakeVibeScript({
        versionOutput: "vibe-acp 3.2.7",
        authStatus: { authenticated: true, authState: "process_env" },
      }),
    );
    await expect(createMistralVibeProvider().status!({ launch })).resolves.toEqual({
      available: true,
      diagnostic: "Signed in",
    });
  });

  it("reports a custom provider such as OpenRouter as configured", async () => {
    const { launch } = await launchAgent(
      createFakeVibeScript({
        versionOutput: "vibe-acp 3.2.7",
        authStatus: { authenticated: true, authState: "unsupported_provider" },
      }),
    );
    await expect(createMistralVibeProvider().status!({ launch })).resolves.toEqual({
      available: true,
      diagnostic: "Configured with custom provider",
    });
  });

  it("maps -32000 unauthenticated errors on session/new to an actionable setup message", async () => {
    const { directory, launch } = await launchAgent(
      createFakeVibeScript({
        sessionNewError: {
          code: -32000,
          message: "Sign in to Mistral to continue.",
          data: null,
        },
      }),
    );
    const provider = createMistralVibeProvider();
    const connection = await provider.connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send({
        type: "session.open",
        requestId: "open-unauth",
        sessionId: "paseo-unauth-1",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
        history: "skip",
      });
      await expect
        .poll(() => findFailedRequest(events, "open-unauth"), { timeout: 5_000 })
        .toBeDefined();

      const failed = findFailedRequest(events, "open-unauth")!;
      expect(failed.error.code).toBe("-32000");
      expect(failed.error.message).toContain("vibe --setup");
      expect(failed.error.message).toContain("MISTRAL_API_KEY");
      expect(failed.error.message).toContain("~/.vibe/config.toml");
      expect(failed.error.message).not.toContain("-32000");
      expect(failed.error.message).not.toContain("[object Object]");
    } finally {
      await connection.close();
    }
  });
  it("maps a -32000 rejected session/prompt to an actionable failed turn", async () => {
    const { directory, launch } = await launchAgent(
      createFakeVibeScript({
        onPromptBody: `send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Sign in to Mistral to continue.", data: null } });`,
      }),
    );
    const connection = await createMistralVibeProvider().connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    try {
      await connection.send({
        type: "session.open",
        requestId: "open-prompt-unauth",
        sessionId: "paseo-prompt-unauth",
        config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
        history: "skip",
      });
      await expect.poll(() => events.some(isSessionReady), { timeout: 5_000 }).toBe(true);
      await connection.send({
        type: "session.prompt",
        sessionId: "paseo-prompt-unauth",
        prompt: {
          clientMessageId: "msg-unauth",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "hello" }] },
        },
      });
      const failedTurn = () =>
        events.find(
          (event): event is Extract<ProviderEvent, { type: "session.turn" }> =>
            event.type === "session.turn" && event.state === "failed",
        );
      await expect.poll(failedTurn, { timeout: 5_000 }).toBeDefined();

      expect(failedTurn()!.error).toMatchObject({ code: "-32000" });
      expect(failedTurn()!.error!.message).toContain("vibe --setup");
      expect(failedTurn()!.error!.message).not.toContain("-32000");
    } finally {
      await connection.close();
    }
  });

  it.each([
    { reported: "vibe-acp 3.2.4", available: false },
    { reported: "vibe-acp 3.2.5", available: true },
    { reported: "vibe-acp 3.10.0", available: true },
    { reported: "vibe-acp 4.0.0", available: true },
    { reported: "vibe-acp 3.2.5-rc.1", available: true },
    { reported: "vibe-acp 3.2.5rc1", available: true },
    { reported: "vibe-acp 3.2.4rc1", available: false },
    { reported: "not a version", available: false },
  ])("gates $reported at 3.2.5 (available: $available)", async ({ reported, available }) => {
    const { launch } = await launchAgent(createFakeVibeScript({ versionOutput: reported }));
    const status = await createMistralVibeProvider().status!({ launch });
    expect(status.available).toBe(available);
    if (!available) {
      expect(status.diagnostic).toContain("3.2.5");
    }
  });

  it("reports a binary whose --version command fails", async () => {
    const { launch } = await launchAgent(createFakeVibeScript({ failVersion: true }));
    const status = await createMistralVibeProvider().status!({ launch });
    expect(status.available).toBe(false);
    expect(status.diagnostic).toContain("did not report its version");
  });

  it("reports an auth probe that exits before answering", async () => {
    const { launch } = await launchAgent(
      createFakeVibeScript({ versionOutput: "vibe-acp 3.2.7", exitOnStartup: true }),
    );
    const status = await createMistralVibeProvider().status!({ launch });
    expect(status.available).toBe(false);
    expect(status.diagnostic).toContain("exited before reporting sign-in status");
  });

  async function waitForPausedProbe(directory: string) {
    return vi.waitFor(
      async () => {
        const pid = Number(await readFile(path.join(directory, "pid"), "utf8"));
        expect(pid).toBeGreaterThan(0);
        return pid;
      },
      { timeout: 5_000 },
    );
  }

  async function resumeAfterSlowStartup(directory: string) {
    await waitForPausedProbe(directory);
    vi.advanceTimersByTime(12_000);
    await writeFile(path.join(directory, "resume"), "");
  }

  it("accepts sign-in after a 12-second Vibe startup", async () => {
    const { directory, launch } = await launchAgent(
      createFakeVibeScript({ pauseOn: "initialize" }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const status = createMistralVibeProvider().status!({ launch });
    await resumeAfterSlowStartup(directory);
    await expect(status).resolves.toMatchObject({ available: true, diagnostic: "Signed in" });
  });

  it("connects after a 12-second Vibe startup", async () => {
    const { directory, launch } = await launchAgent(
      createFakeVibeScript({ pauseOn: "initialize" }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const connection = createMistralVibeProvider().connect({
      launch,
      versions: [1],
      capabilities: ["prompt.message"],
    });
    await resumeAfterSlowStartup(directory);
    await (await connection).close();
  });

  it("terminates a hung sign-in probe", async () => {
    const { directory, launch } = await launchAgent(
      createFakeVibeScript({ pauseOn: "_auth/status" }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = createMistralVibeProvider().status!({ launch });
    const pid = await waitForPausedProbe(directory);
    vi.advanceTimersByTime(20_000);
    const status = await pending;
    expect(status.available).toBe(false);
    expect(status.diagnostic).toContain("Timed out checking Mistral Vibe sign-in status");
    const checkAlive = () => process.kill(pid, 0);
    await vi.waitFor(() => expect(checkAlive).toThrow(/ESRCH/), { timeout: 5_000 });
  });
});
