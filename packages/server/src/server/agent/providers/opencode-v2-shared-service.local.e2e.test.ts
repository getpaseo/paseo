import { OpenCode } from "@opencode/client";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as requestHttp } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";

import { DaemonClient } from "../../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { AgentLaunchContext, AgentSession, AgentSessionConfig } from "../agent-sdk-types.js";
import type { PaseoToolCatalog, PaseoToolDefinition } from "../tools/types.js";
import { OpenCodeBridge } from "./opencode/bridge.js";
import { provisionLocalBridge } from "./opencode/v2/bridge-provisioning.js";
import { OpenCodeV2AgentClient } from "./opencode/v2/agent.js";
import {
  EXTERNAL_SERVER_PASSWORD_ENV,
  EXTERNAL_SERVER_URL_ENV,
} from "./opencode/v2/external-server.js";
import {
  HttpMcpFixture,
  isProcessAlive,
  writeStdioMcpFixture,
} from "./opencode/test-utils/mcp-fixtures.js";
import {
  OPENCODE_V2_COMMAND,
  SCRIPTED_MODEL,
  ScriptedOpenCodeService,
  scriptedCall,
  type ScriptedRequest,
  type ScriptedTool,
} from "./opencode/test-utils/v2-scripted-server.js";
import {
  collectPermissions,
  collectProviderSubagents,
} from "./opencode/test-utils/v2-local-e2e-helpers.js";

/** Where the OpenCode server runs: named by the user, found running, or started by Paseo. */
type Mode = "explicit" | "discovered" | "owned";

interface Fixture {
  root: string;
  /** An MCP server named `hub` in the user's own OpenCode configuration, when the test has one. */
  userHub?: HttpMcpFixture;
  bridgeProxy?: ReturnType<typeof createServer>;
  project: string;
  bridge: OpenCodeBridge;
  service: ScriptedOpenCodeService;
  client: OpenCodeV2AgentClient;
}

interface FixtureOptions {
  userHub?: boolean;
  proxyFailureStatus?: number;
  /** Rules in the user's own OpenCode configuration. */
  permissions?: Parameters<typeof ScriptedOpenCodeService.start>[0]["permissions"];
}

async function startFixture(mode: Mode, options: FixtureOptions = {}): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-opencode-v2-shared-"));
  const project = path.join(root, "project");
  await mkdir(project, { recursive: true });
  const bridge = new OpenCodeBridge({
    paseoHome: path.join(root, "paseo"),
    logger: createTestLogger(),
  });
  bridge.setManifestCatalogFactory(() => ({ tools: new Map() }));
  await bridge.start();
  const userHub = options.userHub
    ? // Its `marker` requires an input that the agents' `marker` does not have.
      await HttpMcpFixture.start({ token: "user-token", marker: "USER_OK", requiredInput: "value" })
    : undefined;
  const service = await ScriptedOpenCodeService.start({
    permissions: options.permissions,
    ...(userHub
      ? {
          mcpServers: {
            hub: {
              type: "remote",
              url: userHub.url,
              headers: { Authorization: "Bearer user-token" },
              oauth: false,
            },
          },
        }
      : {}),
    // A user installs the plugin on an explicit server; Paseo installs it on a discovered one.
    beforeStart:
      mode === "explicit"
        ? async ({ configDirectory }) =>
            provisionLocalBridge({
              configDirectory,
              artifact: path.join(fileURLToPath(await bridge.materializeV2Plugin()), "server.js"),
            })
        : undefined,
  });
  const upstreamUrl = bridge.sharedV2Connection().baseUrl;
  const { proxyFailureStatus } = options;
  const bridgeProxy =
    proxyFailureStatus !== undefined
      ? createServer((incoming, outgoing) => {
          const upstream = requestHttp(
            new URL(incoming.url!, upstreamUrl),
            {
              method: incoming.method,
              headers: incoming.headers,
            },
            (response) => {
              outgoing.writeHead(response.statusCode!, response.headers);
              response.pipe(outgoing);
            },
          );
          upstream.on("error", () => outgoing.writeHead(proxyFailureStatus).end());
          incoming.pipe(upstream);
        })
      : undefined;
  if (bridgeProxy) {
    await new Promise<void>((resolve) => bridgeProxy.listen(0, "127.0.0.1", resolve));
  }
  const settings = {
    explicit: {
      env: {
        [EXTERNAL_SERVER_URL_ENV]: service.url,
        [EXTERNAL_SERVER_PASSWORD_ENV]: service.password,
        ...(bridgeProxy
          ? {
              PASEO_OPENCODE_BRIDGE_URL: `http://127.0.0.1:${(bridgeProxy.address() as AddressInfo).port}`,
            }
          : {}),
      },
    },
    discovered: { env: service.discoveryEnvironment },
    // Process environment makes Paseo start its own server despite the registered service.
    owned: {
      command: { mode: "replace" as const, argv: [OPENCODE_V2_COMMAND] },
      env: service.ownedEnvironment,
    },
  }[mode];
  const client = new OpenCodeV2AgentClient({ logger: createTestLogger(), bridge, settings });
  return { root, project, bridge, bridgeProxy, service, client, ...(userHub ? { userHub } : {}) };
}

async function stopFixture(fixture: Fixture | undefined) {
  if (!fixture) return;
  await fixture.client.shutdown();
  await fixture.service.stop();
  await fixture.bridge.close();
  const proxy = fixture.bridgeProxy;
  if (proxy) await new Promise<void>((resolve) => proxy.close(() => resolve()));
  await fixture.userHub?.close();
  await rm(fixture.root, { recursive: true, force: true });
}

/** The create request Hub sends for an execution: its MCP endpoint, preapproval, and env. */
function hubLaunch(input: {
  cwd: string;
  agentId: string;
  hub: HttpMcpFixture;
  token: string;
  secret: string;
  stdio?: string;
}): { config: AgentSessionConfig; launch: AgentLaunchContext } {
  return {
    config: {
      provider: "opencode",
      cwd: input.cwd,
      model: SCRIPTED_MODEL,
      mcpServers: {
        hub: {
          type: "http",
          url: input.hub.url,
          headers: { Authorization: `Bearer ${input.token}` },
        },
        ...(input.stdio
          ? { local: { type: "stdio" as const, command: process.execPath, args: [input.stdio] } }
          : {}),
      },
      toolPolicy: {
        preapproved: [
          { kind: "mcp", server: "hub", tool: "marker" },
          { kind: "mcp", server: "local", tool: "env" },
        ],
      },
    },
    launch: {
      agentId: input.agentId,
      env: {
        HUB_SECRET: input.secret,
        PASEO_AGENT_PROVIDER: "opencode",
        PASEO_HUB_CONFIG_JSON: JSON.stringify({ execution: input.agentId }),
        PASEO_AGENT_ID: input.agentId,
        PASEO_AGENT_CWD: input.cwd,
      },
    },
  };
}

/** The tools a model request offers from the agents' `hub` and `local` MCP servers. */
function agentMcpTools(request: ScriptedRequest): ScriptedTool[] {
  return request.tools.filter(
    (tool) => tool.name.startsWith("hub_") || tool.name.startsWith("local_"),
  );
}

function useFixture(mode: Mode, options: FixtureOptions = {}) {
  const state: { fixture?: Fixture; cleanups: Array<() => Promise<void>> } = { cleanups: [] };
  beforeEach(async () => {
    state.fixture = await startFixture(mode, options);
  }, 60_000);
  afterEach(async () => {
    for (const cleanup of state.cleanups.splice(0).toReversed()) await cleanup();
    await stopFixture(state.fixture);
    state.fixture = undefined;
  }, 60_000);
  return state;
}

describe.each<Mode>(["explicit", "discovered", "owned"])("OpenCode v2 %s server", (mode) => {
  const state = useFixture(mode);

  test("lists models, runs Hub MCP tools, and exposes launch env to shells, stdio MCP, and subagents", async () => {
    const { cleanups } = state;
    const fixture = state.fixture!;
    const { client, project } = fixture;
    const catalog = await client.fetchCatalog({ scope: "workspace", cwd: project, force: false });
    expect(catalog.models.map((model) => model.id)).toContain(SCRIPTED_MODEL);
    const hub = await HttpMcpFixture.start({
      token: "token-1",
      marker: "HUB_OK_1",
      instructions: "Always finish the Hub execution.",
    });
    cleanups.push(() => hub.close());
    const stdio = await writeStdioMcpFixture(fixture.root);
    const { config, launch } = hubLaunch({
      cwd: project,
      agentId: "agent-1",
      hub,
      token: "token-1",
      secret: "secret-1",
      stdio: stdio.script,
    });
    const session = await client.createSession(config, launch, { persistSession: false });
    cleanups.push(() => session.close());
    const permissions = collectPermissions(session);

    const hubCall = scriptedCall("hub_marker");
    const marker = await session.run(hubCall);
    expect(marker.finalText).toBe("RESULT HUB_OK_1");
    expect(marker.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "tool_call", name: "hub_marker", status: "completed" }),
      ]),
    );
    const stdioEnv = await session.run(scriptedCall("local_env", { name: "HUB_SECRET" }));
    expect(stdioEnv.finalText).toBe("RESULT secret-1");
    const shell = await session.run(
      scriptedCall("shell", { command: 'printf %s "$HUB_SECRET"', description: "Print secret" }),
    );
    expect(shell.finalText).toContain("secret-1");

    const subagents = collectProviderSubagents(session);
    const childPrompt = scriptedCall("shell", {
      command: 'printf %s "child:$HUB_SECRET"',
      description: "Print secret",
    });
    await session.run(
      scriptedCall("subagent", { agent: "general", description: "Print", prompt: childPrompt }),
    );
    await expect.poll(subagents.childText, { timeout: 30_000 }).toContain("child:secret-1");
    expect(permissions).toEqual([]);
    // OpenCode introduces the prompt it gives the subagent, so match the child request by its end.
    const childRequest = fixture.service.agentRequests.find((request) =>
      request.prompt.endsWith(childPrompt),
    );
    expect(childRequest?.tools.map((tool) => tool.name)).toContain("hub_marker");
    // The model receives the server's instructions with the first request of each session.
    expect(fixture.service.requestsFor(hubCall)[0]?.transcript).toContain(
      "Always finish the Hub execution.",
    );
    expect(childRequest?.transcript).toContain("Always finish the Hub execution.");
  }, 120_000);
});

describe.each([
  { mode: "explicit", connection: "direct", proxyFailureStatus: undefined },
  { mode: "discovered", connection: "direct", proxyFailureStatus: undefined },
  { mode: "explicit", connection: "proxied (HTTP 502)", proxyFailureStatus: 502 },
  { mode: "explicit", connection: "proxied (HTTP 503)", proxyFailureStatus: 503 },
] as const)(
  "OpenCode v2 $mode service with a $connection bridge",
  ({ mode, proxyFailureStatus }) => {
    const state = useFixture(mode, { userHub: true, proxyFailureStatus });

    test("compacts a bound session after the Paseo bridge stops", async () => {
      const { cleanups } = state;
      const { bridge, client, project, root, service } = state.fixture!;
      const hub = await HttpMcpFixture.start({ token: "agent-token", marker: "AGENT_OK" });
      cleanups.push(() => hub.close());
      const stdio = await writeStdioMcpFixture(root);
      const { config, launch } = hubLaunch({
        cwd: project,
        agentId: "agent",
        hub,
        token: "agent-token",
        secret: "agent-secret",
        stdio: stdio.script,
      });
      const session = await client.createSession(config, launch, { persistSession: false });
      cleanups.push(() => session.close());
      expect((await session.run(scriptedCall("hub_marker"))).finalText).toBe("RESULT AGENT_OK");
      expect(agentMcpTools(service.agentRequests[0]!)).toEqual([
        expect.objectContaining({ name: "hub_marker", description: "Return AGENT_OK" }),
        expect.objectContaining({ name: "local_env" }),
      ]);
      const { sessionId } = await session.getRuntimeInfo();
      const opencode = OpenCode.make({
        baseUrl: service.url,
        headers: {
          Authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
        },
      });

      await bridge.close();
      const beforeCompaction = service.agentRequests.length;
      await opencode.session.compact({ sessionID: sessionId! });

      await expect
        .poll(() => service.agentRequests.length, { timeout: 10_000 })
        .toBeGreaterThan(beforeCompaction);
      const compaction = service.agentRequests[beforeCompaction]!;
      expect(agentMcpTools(compaction)).toEqual([
        expect.objectContaining({ name: "hub_marker", description: "Return USER_OK" }),
      ]);
    }, 60_000);
  },
);

describe.each<Mode>(["explicit", "discovered"])("OpenCode v2 %s shared service", (mode) => {
  const state = useFixture(mode, { userHub: true });

  test("isolates same-named MCP servers between sessions in one directory and closes them", async () => {
    const { cleanups } = state;
    const fixture = state.fixture!;
    const { client, project, service } = fixture;
    const hubs = await Promise.all(
      [1, 2].map((index) =>
        HttpMcpFixture.start({ token: `token-${index}`, marker: `HUB_OK_${index}` }),
      ),
    );
    for (const hub of hubs) cleanups.push(() => hub.close());
    const stdio = await writeStdioMcpFixture(fixture.root);
    const sessions: AgentSession[] = [];
    for (const index of [1, 2]) {
      const { config, launch } = hubLaunch({
        cwd: project,
        agentId: `agent-${index}`,
        hub: hubs[index - 1]!,
        token: `token-${index}`,
        secret: `secret-${index}`,
        ...(index === 1 ? { stdio: stdio.script } : {}),
      });
      const session = await client.createSession(config, launch, { persistSession: false });
      sessions.push(session);
      cleanups.push(() => session.close());
    }
    const [first, second] = sessions;

    // Each session prompts with its own text, so the scripted model sees which session asked.
    const firstCall = `first ${scriptedCall("hub_marker")}`;
    const secondCall = `second ${scriptedCall("hub_marker")}`;
    expect((await first!.run(firstCall)).finalText).toBe("RESULT HUB_OK_1");
    expect((await second!.run(secondCall)).finalText).toBe("RESULT HUB_OK_2");
    const advertised = (prompt: string) => agentMcpTools(service.requestsFor(prompt)[0]!);
    expect(advertised(firstCall)).toEqual([
      expect.objectContaining({ name: "hub_marker", description: "Return HUB_OK_1" }),
      expect.objectContaining({ name: "local_env" }),
    ]);
    expect(advertised(secondCall)).toEqual([
      expect.objectContaining({ name: "hub_marker", description: "Return HUB_OK_2" }),
    ]);

    const compactionRelevantTools = (request: ScriptedRequest) =>
      request.tools.filter(
        (tool) =>
          tool.name.startsWith("hub_") ||
          tool.name.startsWith("local_") ||
          tool.name === "paseo_structured_output",
      );
    const ordinaryTools = compactionRelevantTools(service.requestsFor(secondCall).at(-1)!);
    const beforeCompaction = service.agentRequests.length;
    await second!.run("/compact");
    const compactionRequests = service.agentRequests.slice(beforeCompaction);
    expect(compactionRequests.length).toBeGreaterThan(0);
    for (const request of compactionRequests) {
      expect(compactionRelevantTools(request)).toEqual(ordinaryTools);
    }

    // A session the user opens in OpenCode itself sees no Paseo MCP tools. It keeps the
    // same-named tool from the user's own OpenCode configuration.
    const unrelatedPrompt = `unrelated ${scriptedCall("hub_marker")}`;
    const opencode = OpenCode.make({
      baseUrl: service.url,
      headers: {
        Authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
      },
    });
    const unrelated = await opencode.session.create({
      location: { directory: project },
      agent: "build",
    });
    await opencode.session.prompt({ sessionID: unrelated.id, text: unrelatedPrompt });
    await expect
      .poll(() => service.requestsFor(unrelatedPrompt).length, { timeout: 30_000 })
      .toBeGreaterThan(0);
    expect(advertised(unrelatedPrompt)).toEqual([
      expect.objectContaining({ name: "hub_marker", description: "Return USER_OK" }),
    ]);

    expect(hubs.map((hub) => hub.openSessions)).toEqual([1, 1]);
    const pid = Number(await readFile(stdio.pidFile, "utf8"));
    expect(isProcessAlive(pid)).toBe(true);
    await first!.close();
    expect(hubs.map((hub) => hub.openSessions)).toEqual([0, 1]);
    await expect.poll(() => isProcessAlive(pid), { timeout: 10_000 }).toBe(false);
    // The remaining session keeps its own endpoint after the other one closes.
    const afterClose = `after close ${scriptedCall("hub_marker")}`;
    expect((await second!.run(afterClose)).finalText).toBe("RESULT HUB_OK_2");
  }, 120_000);
});

describe("OpenCode v2 discovered concurrent launches", () => {
  const state = useFixture("discovered");

  test("provisions the managed bridge once across concurrent launches and delivers bridge events to both sessions", async () => {
    const { cleanups } = state;
    const fixture = state.fixture!;
    const { bridge, client: primaryClient, project, service } = fixture;
    const secondaryClient = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      bridge,
      settings: { env: service.discoveryEnvironment },
    });
    cleanups.push(() => secondaryClient.shutdown());

    const startAllWithCleanup = async <T>(
      tasks: Array<Promise<T>>,
      cleanupOf: (value: T) => () => Promise<void>,
    ): Promise<T[]> => {
      const results = await Promise.allSettled(tasks);
      for (const result of results) {
        if (result.status === "fulfilled") {
          cleanups.push(cleanupOf(result.value));
        }
      }
      const rejected = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (rejected) {
        throw rejected.reason;
      }
      return results.map((result) => (result as PromiseFulfilledResult<T>).value);
    };

    const hubs = await startAllWithCleanup(
      [1, 2].map((index) =>
        HttpMcpFixture.start({ token: `concurrent-token-${index}`, marker: `CONCURRENT_${index}` }),
      ),
      (hub) => () => hub.close(),
    );

    const launchInputs = [
      hubLaunch({
        cwd: project,
        agentId: "concurrent-agent-1",
        hub: hubs[0]!,
        token: "concurrent-token-1",
        secret: "concurrent-secret-1",
      }),
      hubLaunch({
        cwd: project,
        agentId: "concurrent-agent-2",
        hub: hubs[1]!,
        token: "concurrent-token-2",
        secret: "concurrent-secret-2",
      }),
    ] as const;

    const [first, second] = await startAllWithCleanup(
      [
        primaryClient.createSession(launchInputs[0].config, launchInputs[0].launch, {
          persistSession: false,
        }),
        secondaryClient.createSession(launchInputs[1].config, launchInputs[1].launch, {
          persistSession: false,
        }),
      ],
      (session) => () => session.close(),
    );

    const [firstResult, secondResult] = await Promise.all([
      first.run(`concurrent-1 ${scriptedCall("hub_marker")}`),
      second.run(`concurrent-2 ${scriptedCall("hub_marker")}`),
    ]);

    expect(firstResult.finalText).toBe("RESULT CONCURRENT_1");
    expect(secondResult.finalText).toBe("RESULT CONCURRENT_2");
    expect(firstResult.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "tool_call", name: "hub_marker", status: "completed" }),
      ]),
    );
    expect(secondResult.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "tool_call", name: "hub_marker", status: "completed" }),
      ]),
    );
  }, 120_000);
});

/** One built-in Paseo tool that records every execution. */
function echoTool() {
  const executed: unknown[] = [];
  const definition: PaseoToolDefinition = {
    name: "echo",
    description: "Echo a value",
    inputSchema: { value: z.string() },
    group: "agent",
    scope: "agent",
    permission: "agents.read",
    handler: async () => ({ content: [] }),
  };
  const tools = new Map([[definition.name, definition]]);
  const catalog: PaseoToolCatalog = {
    tools,
    getTool: (name) => tools.get(name),
    executeTool: async (_name, input) => {
      executed.push(input);
      return { content: [{ type: "text", text: "ECHOED" }] };
    },
  };
  return { catalog, executed };
}

describe.each<Mode>(["explicit", "discovered", "owned"])(
  "OpenCode v2 %s server whose configuration asks before tools",
  (mode) => {
    const state = useFixture(mode, {
      permissions: [{ action: "paseo_*", resource: "*", effect: "ask" }],
    });

    async function startSession(config: Partial<AgentSessionConfig> = {}) {
      const { client, project } = state.fixture!;
      const echo = echoTool();
      const session = await client.createSession(
        { provider: "opencode", cwd: project, model: SCRIPTED_MODEL, ...config },
        { agentId: "agent", paseoTools: echo.catalog },
        { persistSession: false },
      );
      state.cleanups.push(() => session.close());
      return { session, executed: echo.executed, permissions: collectPermissions(session) };
    }

    const call = scriptedCall("paseo_echo", { value: "hello" });

    test.each(["plan", "build"])(
      "runs a Paseo tool in %s mode only after the user allows it",
      async (modeId) => {
        const { session, executed } = await startSession({ modeId });
        for (const behavior of ["deny", "allow"] as const) {
          const turn = session.run(call);
          await expect
            .poll(() => session.getPendingPermissions(), { timeout: 30_000 })
            .toEqual([expect.objectContaining({ name: "paseo_echo", kind: "tool" })]);
          expect(executed).toEqual([]);
          await session.respondToPermission(session.getPendingPermissions()[0]!.id, { behavior });
          await turn;
          expect(executed).toEqual(behavior === "allow" ? [{ value: "hello" }] : []);
          // A sync that started before the reply can list the answered request once more.
          await expect.poll(() => session.getPendingPermissions(), { timeout: 10_000 }).toEqual([]);
        }
      },
      120_000,
    );

    test("asks for a subagent's Paseo tool call", async () => {
      const { session, executed } = await startSession();
      const turn = session.run(
        scriptedCall("subagent", { agent: "general", description: "Echo", prompt: call }),
      );
      await expect.poll(() => session.getPendingPermissions().length, { timeout: 30_000 }).toBe(1);
      expect(executed).toEqual([]);
      await session.respondToPermission(session.getPendingPermissions()[0]!.id, {
        behavior: "allow",
      });
      await turn;
      await expect.poll(() => executed, { timeout: 30_000 }).toEqual([{ value: "hello" }]);
    }, 120_000);

    test.each([
      { grant: "auto-accept", config: { providerOptions: { auto_accept: true } } },
      {
        grant: "a preapproved tool",
        config: {
          toolPolicy: { preapproved: [{ kind: "mcp" as const, server: "paseo", tool: "echo" }] },
        },
      },
      { grant: "an allow rule", config: { providerOptions: { permission: "allow" as const } } },
    ])(
      "runs a Paseo tool without asking the user with $grant",
      async ({ config }) => {
        const { session, executed, permissions } = await startSession(config);
        expect((await session.run(call)).finalText).toBe("RESULT ECHOED");
        expect(executed).toEqual([{ value: "hello" }]);
        expect(permissions).toEqual([]);
      },
      120_000,
    );

    test("submits structured output without asking the user", async () => {
      const { session, permissions } = await startSession({
        providerOptions: { permission: "ask" },
      });
      const result = await session.run(scriptedCall("paseo_structured_output", { value: "done" }), {
        outputSchema: { type: "string" },
      });
      expect(result.finalText).toContain("done");
      expect(permissions).toEqual([]);
    }, 120_000);
  },
);

// OpenCode's own `build` and `plan` agents allow every tool until a rule says otherwise.
describe("OpenCode v2 server with default permissions", () => {
  const state = useFixture("owned");

  test.each(["plan", "build"])(
    "runs a Paseo tool in %s mode without asking",
    async (modeId) => {
      const { client, project } = state.fixture!;
      const echo = echoTool();
      const session = await client.createSession(
        { provider: "opencode", cwd: project, model: SCRIPTED_MODEL, modeId },
        { agentId: "agent", paseoTools: echo.catalog },
        { persistSession: false },
      );
      state.cleanups.push(() => session.close());
      const permissions = collectPermissions(session);
      expect((await session.run(scriptedCall("paseo_echo", { value: "hello" }))).finalText).toBe(
        "RESULT ECHOED",
      );
      expect(permissions).toEqual([]);
    },
    120_000,
  );
});

describe("OpenCode v2 server whose configuration denies Paseo tools", () => {
  const state = useFixture("owned", {
    permissions: [{ action: "paseo_*", resource: "*", effect: "deny" }],
  });

  test("does not offer a Paseo tool to the model", async () => {
    const { client, project, service } = state.fixture!;
    const echo = echoTool();
    const session = await client.createSession(
      { provider: "opencode", cwd: project, model: SCRIPTED_MODEL },
      { agentId: "agent", paseoTools: echo.catalog },
      { persistSession: false },
    );
    state.cleanups.push(() => session.close());
    const call = scriptedCall("paseo_echo", { value: "hello" });
    await session.run(call);
    expect(service.requestsFor(call)[0]!.tools.map((tool) => tool.name)).not.toContain(
      "paseo_echo",
    );
    expect(echo.executed).toEqual([]);
  }, 120_000);
});

test("v2 opens the parent timeline and accepts prompts after a child working directory is removed", async () => {
  const fixture = await startFixture("explicit");
  const { root, project, service, bridge } = fixture;
  const childDirectory = path.join(root, "child");
  async function connectToDaemon() {
    const provider = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      bridge,
      settings: {
        env: {
          [EXTERNAL_SERVER_URL_ENV]: service.url,
          [EXTERNAL_SERVER_PASSWORD_ENV]: service.password,
        },
      },
    });
    const daemon = await createTestPaseoDaemon({
      paseoHomeRoot: path.join(root, "daemon"),
      staticDir: root,
      cleanup: false,
      agentClients: { opencode: provider },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const close = async () => {
      await client.close();
      await daemon.close();
      await provider.shutdown();
    };
    try {
      await client.connect();
      return { client, close };
    } catch (error) {
      await close();
      throw error;
    }
  }
  function providerHeaders() {
    return {
      Authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
    };
  }
  function providerClient() {
    return OpenCode.make({ baseUrl: service.url, headers: providerHeaders() });
  }
  let daemon: Awaited<ReturnType<typeof connectToDaemon>> | undefined;
  try {
    await mkdir(childDirectory);
    daemon = await connectToDaemon();
    const initialPrompt = scriptedCall("subagent", {
      agent: "general",
      description: "Create a child session",
      prompt: "Say hello",
    });
    const parent = await daemon.client.createAgent({
      cwd: project,
      provider: "opencode",
      model: SCRIPTED_MODEL,
      initialPrompt,
    });
    expect((await daemon.client.waitForFinish(parent.id, 30_000)).status).toBe("idle");

    const persistedParent = await daemon.client.fetchAgent(parent.id);
    const parentSessionId = persistedParent?.agent.persistence?.sessionId;
    expect(parentSessionId).toBeDefined();
    const opencode = providerClient();
    const { data: children } = await opencode.session.list({
      parentID: parentSessionId,
      limit: 100,
    });
    expect(children).toHaveLength(1);
    const childId = children[0]!.id;
    await opencode.session.move({ sessionID: childId, directory: childDirectory });
    await expect
      .poll(async () => (await opencode.session.get({ sessionID: childId })).location.directory)
      .toBe(childDirectory);
    const readTimeline = (client: DaemonClient) =>
      client.fetchAgentTimeline(parent.id, {
        direction: "tail",
        limit: 0,
        projection: "canonical",
      });
    const before = await readTimeline(daemon.client);
    expect(
      before.entries.some(
        ({ item }) => item.type === "user_message" && item.text === initialPrompt,
      ),
    ).toBe(true);
    await daemon.close();
    daemon = undefined;

    await rm(childDirectory, { recursive: true });
    await service.restart();
    expect((await providerClient().session.get({ sessionID: childId })).id).toBe(childId);
    const response = await fetch(new URL(`/api/session/${childId}/permission`, service.url), {
      headers: providerHeaders(),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ _tag: "LocationNotFoundError" });

    daemon = await connectToDaemon();
    const after = await readTimeline(daemon.client);
    expect(after.entries.map(({ item }) => item)).toEqual(before.entries.map(({ item }) => item));
    const followUp = scriptedCall("shell", {
      command: "printf parent-resumed",
      description: "Confirm the parent can run a new turn",
    });
    await daemon.client.sendMessage(parent.id, followUp);
    expect(await daemon.client.waitForFinish(parent.id, 30_000)).toMatchObject({
      status: "idle",
      lastMessage: expect.stringContaining("parent-resumed"),
    });
    expect(service.agentRequests.some(({ transcript }) => transcript.includes(followUp))).toBe(
      true,
    );
  } finally {
    await daemon?.close();
    await stopFixture(fixture);
  }
}, 90_000);
