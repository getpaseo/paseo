import { isDeepStrictEqual } from "node:util";
import pino from "pino";
import { describe, expect, test } from "vitest";
import type {
  AgentToolMetadata,
  AttachedAgentTool,
  PluginSessionOpenResult,
  PluginSessionRefreshOptions,
  SessionOpenAgentFacts,
  SessionOpenWireRequest,
} from "./agent-tools.js";
import {
  SessionAttachments,
  type SessionAttachmentPlugins,
  type SessionOpenPlugin,
} from "./session-attachments.js";

function makeTool(name: string, description = `Tool ${name}`): AgentToolMetadata {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {} },
  };
}

function makeRequest(overrides: Partial<SessionOpenWireRequest> = {}): SessionOpenWireRequest {
  return {
    agentId: "agent-1",
    workspaceId: "wks-1",
    provider: "codex",
    cwd: "/repo",
    reason: "create",
    purpose: "interactive",
    title: "Test Agent",
    background: false,
    labels: {},
    metadata: {},
    capabilities: {
      tools: true,
      disabledTools: [],
      appendSystemPrompt: true,
      mcpServers: true,
    },
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
  };
}

function makeFacts(request: SessionOpenWireRequest): SessionOpenAgentFacts {
  return {
    workspaceId: request.workspaceId,
    title: request.title,
    background: request.background,
    labels: request.labels,
    metadata: request.metadata,
  };
}

function makeRefreshOptions(
  request: SessionOpenWireRequest,
  reserved: Iterable<string> = [],
): PluginSessionRefreshOptions {
  const reservedSet = new Set(reserved);
  const facts = makeFacts(request);
  return {
    async reservedToolNames() {
      return reservedSet;
    },
    async agentFacts() {
      return facts;
    },
  };
}

interface RecordingLogger {
  logger: pino.Logger;
  warnings: Array<{ payload: Record<string, unknown>; msg: string }>;
}

function createRecordingLogger(): RecordingLogger {
  const warnings: Array<{ payload: Record<string, unknown>; msg: string }> = [];
  const base = pino({ level: "silent" });
  const logger = Object.create(base) as pino.Logger;
  logger.warn = ((payload: Record<string, unknown>, msg?: string) => {
    warnings.push({ payload, msg: msg ?? "" });
  }) as pino.Logger["warn"];
  return { logger, warnings };
}

function createPlugin(options: {
  id: string;
  instanceId: string;
  tools: () => AgentToolMetadata[];
  env?: () => Record<string, string>;
  onOpen?: (input: SessionOpenWireRequest) => void;
  shouldThrow?: () => Error | null;
}): SessionOpenPlugin {
  return {
    id: options.id,
    instanceId: options.instanceId,
    async open(input) {
      options.onOpen?.(input);
      const err = options.shouldThrow?.();
      if (err) throw err;
      return {
        ...input,
        env: options.env ? { ...input.env, ...options.env() } : input.env,
        tools: options.tools(),
      };
    },
    detach() {},
  };
}

// ---------------------------------------------------------------------------
// Exact pre-optimization baseline implementation for equivalence verification
// ---------------------------------------------------------------------------

interface BaselineContribution {
  pluginId: string;
  pluginInstanceId: string;
  input: SessionOpenWireRequest;
  output: SessionOpenWireRequest;
  tools: AttachedAgentTool[];
  synced: boolean;
  failed: boolean;
}

interface BaselineAttachment {
  base: SessionOpenWireRequest;
  launched: readonly BaselineContribution[];
  contributions: BaselineContribution[];
  stale: boolean;
}

class BaselineSessionAttachments {
  private readonly attachments = new Map<string, BaselineAttachment>();
  private readonly pending = new Map<string, BaselineAttachment>();

  constructor(
    private readonly plugins: SessionAttachmentPlugins,
    private readonly logger: pino.Logger,
  ) {}

  async open(request: SessionOpenWireRequest): Promise<PluginSessionOpenResult> {
    this.plugins.detachEverywhere(request.agentId);
    for (const contribution of this.attachments.get(request.agentId)?.contributions ?? []) {
      contribution.synced = false;
    }
    const base: SessionOpenWireRequest = { ...request, tools: [], mcpServers: {} };
    const contributions: BaselineContribution[] = [];
    let current = base;
    for (const plugin of this.plugins.sessionOpenPlugins()) {
      const input: SessionOpenWireRequest = { ...current, tools: [], mcpServers: {} };
      try {
        const output = await plugin.open(input);
        const tools: AttachedAgentTool[] = output.tools.map((tool) => ({
          ...tool,
          pluginId: plugin.id,
          pluginInstanceId: plugin.instanceId,
        }));
        baselineAssertNoToolCollision(contributions, plugin.id, tools);
        contributions.push({
          pluginId: plugin.id,
          pluginInstanceId: plugin.instanceId,
          input,
          output,
          tools,
          synced: true,
          failed: false,
        });
        current = output;
      } catch (error) {
        this.plugins.detachEverywhere(request.agentId);
        throw new Error(
          `Plugin ${plugin.id} agent.open.before failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    const launch = baselineComposeLaunch(base, contributions);
    if (request.purpose === "interactive") {
      this.pending.set(request.agentId, {
        base,
        launched: contributions,
        contributions: [...contributions],
        stale: false,
      });
    }
    return launch;
  }

  launched(agentId: string): void {
    const opened = this.pending.get(agentId);
    if (!opened) return;
    this.pending.delete(agentId);
    this.attachments.set(agentId, opened);
  }

  tools(agentId: string): AttachedAgentTool[] {
    const running = new Map(
      this.plugins.sessionOpenPlugins().map((plugin) => [plugin.id, plugin.instanceId]),
    );
    const attachment = this.pending.get(agentId) ?? this.attachments.get(agentId);
    return (attachment?.contributions ?? [])
      .filter(
        (contribution) =>
          contribution.synced &&
          running.get(contribution.pluginId) === contribution.pluginInstanceId,
      )
      .flatMap((contribution) => contribution.tools);
  }

  async refresh(
    agentId: string,
    options: PluginSessionRefreshOptions,
  ): Promise<{ stale: boolean }> {
    const attachment = this.attachments.get(agentId);
    if (!attachment || this.pending.has(agentId)) return { stale: false };
    const running = this.plugins.sessionOpenPlugins();
    const isCurrent =
      running.length === attachment.contributions.length &&
      running.every((plugin, index) => {
        const contribution = attachment.contributions[index];
        return (
          contribution.synced &&
          contribution.pluginId === plugin.id &&
          contribution.pluginInstanceId === plugin.instanceId
        );
      });
    if (isCurrent) return { stale: attachment.stale };

    const recorded = new Map(
      attachment.contributions.map((contribution) => [contribution.pluginId, contribution]),
    );
    let previous = attachment.base;
    const contributions: BaselineContribution[] = [];
    const replayed: { contribution: BaselineContribution; plugin: SessionOpenPlugin }[] = [];
    let facts: SessionOpenAgentFacts | undefined;
    for (const plugin of running) {
      const before = recorded.get(plugin.id);
      if (
        before &&
        before.synced &&
        before.pluginInstanceId === plugin.instanceId &&
        isDeepStrictEqual(baselineChainedFields(before.input), baselineChainedFields(previous))
      ) {
        contributions.push(before);
        previous = before.output;
        continue;
      }
      facts ??= await options.agentFacts();
      const input: SessionOpenWireRequest = {
        ...previous,
        ...facts,
        tools: [],
        mcpServers: {},
      };
      let contribution: BaselineContribution;
      try {
        const output = await plugin.open({ ...input, reason: "refresh" });
        const stampedTools: AttachedAgentTool[] = [];
        for (const tool of output.tools) {
          stampedTools.push({
            ...tool,
            pluginId: plugin.id,
            pluginInstanceId: plugin.instanceId,
          });
        }
        contribution = {
          pluginId: plugin.id,
          pluginInstanceId: plugin.instanceId,
          input,
          output,
          tools: stampedTools,
          synced: true,
          failed: false,
        };
      } catch (error) {
        this.logger.warn(
          { err: error, pluginId: plugin.id, agentId: input.agentId },
          "Plugin session refresh failed",
        );
        contribution = {
          pluginId: plugin.id,
          pluginInstanceId: plugin.instanceId,
          input,
          output: input,
          tools: [],
          synced: true,
          failed: true,
        };
      }
      contributions.push(contribution);
      replayed.push({ contribution, plugin });
      previous = contribution.output;
    }

    const owners = new Map(
      attachment.contributions.flatMap((contribution) =>
        contribution.tools.map((tool) => [tool.name, contribution.pluginId] as const),
      ),
    );
    await this.dropCollidingTools(agentId, owners, contributions, replayed, options);

    attachment.contributions = contributions;
    attachment.stale =
      contributions.some((contribution) => contribution.failed) ||
      !isDeepStrictEqual(
        baselineLaunchContract(baselineComposeLaunch(attachment.base, attachment.launched)),
        baselineLaunchContract(baselineComposeLaunch(attachment.base, contributions)),
      );
    return { stale: attachment.stale };
  }

  private async dropCollidingTools(
    agentId: string,
    owners: ReadonlyMap<string, string>,
    contributions: BaselineContribution[],
    replayed: { contribution: BaselineContribution }[],
    options: PluginSessionRefreshOptions,
  ): Promise<void> {
    if (replayed.every(({ contribution }) => contribution.tools.length === 0)) return;
    const changed = new Set(replayed.map(({ contribution }) => contribution));
    const taken = new Set(await options.reservedToolNames());
    for (const contribution of contributions) {
      if (!changed.has(contribution)) for (const tool of contribution.tools) taken.add(tool.name);
    }
    const ownedElsewhere = (contribution: BaselineContribution, name: string) => {
      const owner = owners.get(name);
      if (owner === undefined || owner === contribution.pluginId) return false;
      return contributions.some(
        (other) => other.pluginId === owner && other.tools.some((tool) => tool.name === name),
      );
    };
    for (const contribution of changed) {
      const conflict = contribution.tools.find(
        (tool) => taken.has(tool.name) || ownedElsewhere(contribution, tool.name),
      );
      if (conflict) {
        this.logger.warn(
          { agentId, pluginId: contribution.pluginId, tool: conflict.name },
          "Refreshed plugin tool collides with another agent tool",
        );
        contribution.tools = [];
        contribution.failed = true;
        continue;
      }
      for (const tool of contribution.tools) taken.add(tool.name);
    }
  }
}

function baselineChainedFields(request: SessionOpenWireRequest) {
  return {
    env: request.env,
    appendSystemPrompt: request.appendSystemPrompt ?? [],
    wrap: request.wrap ?? null,
  };
}

function baselineComposeLaunch(
  base: SessionOpenWireRequest,
  contributions: readonly BaselineContribution[],
): PluginSessionOpenResult {
  const mcpServers: SessionOpenWireRequest["mcpServers"] = {};
  const mcpServerOwners: Record<string, string> = {};
  for (const contribution of contributions) {
    for (const [name, server] of Object.entries(contribution.output.mcpServers)) {
      mcpServers[name] = server;
      mcpServerOwners[name] = contribution.pluginId;
    }
  }
  return {
    ...(contributions.at(-1)?.output ?? base),
    tools: contributions.flatMap((contribution) => contribution.tools),
    mcpServers,
    mcpServerOwners,
  };
}

function baselineLaunchContract(launch: PluginSessionOpenResult) {
  return {
    ...baselineChainedFields(launch),
    mcpServers: launch.mcpServers,
    tools: launch.tools.map(({ pluginId, name, title, description, inputSchema }) => ({
      pluginId,
      name,
      title,
      description,
      inputSchema,
    })),
  };
}

function baselineAssertNoToolCollision(
  contributions: readonly BaselineContribution[],
  pluginId: string,
  tools: readonly AttachedAgentTool[],
): void {
  for (const tool of tools) {
    const owner = contributions.find((contribution) =>
      contribution.tools.some((entry) => entry.name === tool.name),
    );
    if (owner) {
      throw new Error(
        `Agent tool ${tool.name} from plugin ${pluginId} collides with plugin ${owner.pluginId}`,
      );
    }
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("SessionAttachments", () => {
  test("collision-free open attaches stamped tools from all plugins", async () => {
    const detached: string[] = [];
    const pluginList: SessionOpenPlugin[] = [
      createPlugin({
        id: "plugin-a",
        instanceId: "inst-a-1",
        tools: () => [makeTool("tool_a1"), makeTool("tool_a2")],
      }),
      createPlugin({
        id: "plugin-b",
        instanceId: "inst-b-1",
        tools: () => [makeTool("tool_b1")],
      }),
    ];
    const plugins: SessionAttachmentPlugins = {
      sessionOpenPlugins: () => pluginList,
      detachEverywhere: (agentId) => detached.push(agentId),
    };
    const attachments = new SessionAttachments(plugins, pino({ level: "silent" }));

    const result = await attachments.open(makeRequest());
    expect(result.tools.map((t) => `${t.pluginId}:${t.pluginInstanceId}:${t.name}`)).toEqual([
      "plugin-a:inst-a-1:tool_a1",
      "plugin-a:inst-a-1:tool_a2",
      "plugin-b:inst-b-1:tool_b1",
    ]);

    attachments.launched("agent-1");
    expect(attachments.tools("agent-1")).toEqual(result.tools);
    expect(detached).toEqual(["agent-1"]);
  });

  test("colliding open reports the exact first colliding tool and owner, and detaches", async () => {
    const detached: string[] = [];
    const pluginList: SessionOpenPlugin[] = [
      createPlugin({
        id: "plugin-a",
        instanceId: "inst-a-1",
        tools: () => [makeTool("shared_tool"), makeTool("tool_a")],
      }),
      createPlugin({
        id: "plugin-b",
        instanceId: "inst-b-1",
        tools: () => [makeTool("tool_b"), makeTool("shared_tool")],
      }),
    ];
    const plugins: SessionAttachmentPlugins = {
      sessionOpenPlugins: () => pluginList,
      detachEverywhere: (agentId) => detached.push(agentId),
    };
    const attachments = new SessionAttachments(plugins, pino({ level: "silent" }));

    await expect(attachments.open(makeRequest())).rejects.toThrow(
      "Plugin plugin-b agent.open.before failed: Agent tool shared_tool from plugin plugin-b collides with plugin plugin-a",
    );
    expect(detached).toEqual(["agent-1", "agent-1"]);
    expect(attachments.tools("agent-1")).toEqual([]);
  });

  test("duplicate tool name within the same plugin does not self-collide on open", async () => {
    const pluginList: SessionOpenPlugin[] = [
      createPlugin({
        id: "plugin-a",
        instanceId: "inst-a-1",
        tools: () => [makeTool("dup_tool"), makeTool("dup_tool")],
      }),
    ];
    const attachments = new SessionAttachments(
      { sessionOpenPlugins: () => pluginList, detachEverywhere() {} },
      pino({ level: "silent" }),
    );

    const result = await attachments.open(makeRequest());
    expect(result.tools.map((t) => t.name)).toEqual(["dup_tool", "dup_tool"]);
  });

  test("refresh keeps previous owner's tool when an earlier replayed plugin tries to steal it", async () => {
    let toolsA = [makeTool("tool_a")];
    let toolsB = [makeTool("tool_b")];
    let pluginList: SessionOpenPlugin[] = [
      createPlugin({ id: "plugin-a", instanceId: "a-1", tools: () => toolsA }),
      createPlugin({ id: "plugin-b", instanceId: "b-1", tools: () => toolsB }),
    ];
    const { logger, warnings } = createRecordingLogger();
    const attachments = new SessionAttachments(
      { sessionOpenPlugins: () => pluginList, detachEverywhere() {} },
      logger,
    );
    const request = makeRequest();
    await attachments.open(request);
    attachments.launched("agent-1");

    // Both plugins restart; plugin-a (earlier in order) tries to claim tool_b while plugin-b still returns it.
    toolsA = [makeTool("tool_a"), makeTool("tool_b")];
    toolsB = [makeTool("tool_b")];
    pluginList = [
      createPlugin({ id: "plugin-a", instanceId: "a-2", tools: () => toolsA }),
      createPlugin({ id: "plugin-b", instanceId: "b-2", tools: () => toolsB }),
    ];

    const refreshed = await attachments.refresh("agent-1", makeRefreshOptions(request));
    expect(refreshed).toEqual({ stale: true });
    expect(attachments.tools("agent-1").map((t) => `${t.pluginId}:${t.name}`)).toEqual([
      "plugin-b:tool_b",
    ]);
    expect(warnings).toEqual([
      {
        payload: { agentId: "agent-1", pluginId: "plugin-a", tool: "tool_b" },
        msg: "Refreshed plugin tool collides with another agent tool",
      },
    ]);
  });

  test("refresh allows claiming a tool when previous owner drops it or fails earlier in the same refresh", async () => {
    let toolsB = [makeTool("tool_b")];
    let toolsA = [makeTool("tool_a")];
    let pluginList: SessionOpenPlugin[] = [
      createPlugin({ id: "plugin-b", instanceId: "b-1", tools: () => toolsB }),
      createPlugin({ id: "plugin-a", instanceId: "a-1", tools: () => toolsA }),
    ];
    const { logger, warnings } = createRecordingLogger();
    const attachments = new SessionAttachments(
      { sessionOpenPlugins: () => pluginList, detachEverywhere() {} },
      logger,
    );
    const request = makeRequest();
    await attachments.open(request);
    attachments.launched("agent-1");

    // plugin-b (earlier) collides with a reserved tool, so its tools are dropped; plugin-a can now take tool_b.
    toolsB = [makeTool("reserved_tool"), makeTool("tool_b")];
    toolsA = [makeTool("tool_a"), makeTool("tool_b")];
    pluginList = [
      createPlugin({ id: "plugin-b", instanceId: "b-2", tools: () => toolsB }),
      createPlugin({ id: "plugin-a", instanceId: "a-2", tools: () => toolsA }),
    ];

    const refreshed = await attachments.refresh(
      "agent-1",
      makeRefreshOptions(request, ["reserved_tool"]),
    );
    expect(refreshed).toEqual({ stale: true });
    expect(attachments.tools("agent-1").map((t) => `${t.pluginId}:${t.name}`)).toEqual([
      "plugin-a:tool_a",
      "plugin-a:tool_b",
    ]);
    expect(warnings).toEqual([
      {
        payload: { agentId: "agent-1", pluginId: "plugin-b", tool: "reserved_tool" },
        msg: "Refreshed plugin tool collides with another agent tool",
      },
    ]);
  });

  test("refresh drops tools colliding with unchanged plugins or reserved names, and preserves stale=false when unchanged", async () => {
    let toolsA = [makeTool("tool_a")];
    let toolsB = [makeTool("tool_b")];
    let pluginList: SessionOpenPlugin[] = [
      createPlugin({ id: "plugin-a", instanceId: "a-1", tools: () => toolsA }),
      createPlugin({ id: "plugin-b", instanceId: "b-1", tools: () => toolsB }),
    ];
    const attachments = new SessionAttachments(
      { sessionOpenPlugins: () => pluginList, detachEverywhere() {} },
      pino({ level: "silent" }),
    );
    const request = makeRequest();
    await attachments.open(request);
    attachments.launched("agent-1");

    // Restart plugin-b with identical tools -> stale stays false.
    pluginList = [
      pluginList[0],
      createPlugin({ id: "plugin-b", instanceId: "b-2", tools: () => toolsB }),
    ];
    expect(await attachments.refresh("agent-1", makeRefreshOptions(request))).toEqual({
      stale: false,
    });

    // Restart plugin-b colliding with unchanged plugin-a -> plugin-b drops its tools and session becomes stale.
    toolsB = [makeTool("tool_b"), makeTool("tool_a")];
    pluginList = [
      pluginList[0],
      createPlugin({ id: "plugin-b", instanceId: "b-3", tools: () => toolsB }),
    ];
    expect(await attachments.refresh("agent-1", makeRefreshOptions(request))).toEqual({
      stale: true,
    });
    expect(attachments.tools("agent-1").map((t) => `${t.pluginId}:${t.name}`)).toEqual([
      "plugin-a:tool_a",
    ]);
  });

  test("randomized equivalence against baseline across open and multi-step refresh scenarios", async () => {
    const rng = mulberry32(20261213);

    for (let trial = 0; trial < 40; trial += 1) {
      const pluginCount = 3 + Math.floor(rng() * 10);
      const toolPoolSize = pluginCount * 4;
      const toolPool = Array.from({ length: toolPoolSize }, (_, i) => `tool_${i}`);

      const pickTools = (
        count: number,
        uniquePool?: string[],
        allowOverlap = true,
      ): AgentToolMetadata[] => {
        const result: AgentToolMetadata[] = [];
        const source = uniquePool ?? toolPool;
        for (let i = 0; i < count; i += 1) {
          const idx = Math.floor(rng() * source.length);
          const name = source[idx]!;
          if (!allowOverlap && result.some((t) => t.name === name)) continue;
          result.push(makeTool(name));
        }
        return result;
      };

      // Initial open: sometimes colliding, usually collision-free so we can exercise refreshes.
      const forceOpenCollision = trial % 5 === 0;
      const initialSpecs: Array<{
        id: string;
        instanceId: string;
        tools: AgentToolMetadata[];
        failOpen: boolean;
      }> = [];
      for (let idx = 0; idx < pluginCount; idx += 1) {
        const id = `plugin_${idx}`;
        const toolCount = 1 + Math.floor(rng() * 4);
        const tools: AgentToolMetadata[] = forceOpenCollision ? pickTools(toolCount) : [];
        if (!forceOpenCollision) {
          for (let t = 0; t < toolCount; t += 1) tools.push(makeTool(`p${idx}_t${t}`));
        }
        initialSpecs.push({ id, instanceId: `${id}_v1`, tools, failOpen: false });
      }

      const makePluginList = (
        specs: Array<{
          id: string;
          instanceId: string;
          tools: AgentToolMetadata[];
          failOpen?: boolean;
        }>,
      ): SessionOpenPlugin[] =>
        specs.map((spec) =>
          createPlugin({
            id: spec.id,
            instanceId: spec.instanceId,
            tools: () => spec.tools,
            shouldThrow: () => (spec.failOpen ? new Error(`boom-${spec.id}`) : null),
          }),
        );

      let currentPlugins = makePluginList(initialSpecs);
      const baseLog = createRecordingLogger();
      const optLog = createRecordingLogger();

      const baseAttachments = new BaselineSessionAttachments(
        { sessionOpenPlugins: () => currentPlugins, detachEverywhere() {} },
        baseLog.logger,
      );
      const optAttachments = new SessionAttachments(
        { sessionOpenPlugins: () => currentPlugins, detachEverywhere() {} },
        optLog.logger,
      );

      const request = makeRequest({ agentId: `agent-${trial}` });
      let baseOpenResult: PluginSessionOpenResult | undefined;
      let optOpenResult: PluginSessionOpenResult | undefined;
      let baseOpenError: string | undefined;
      let optOpenError: string | undefined;

      try {
        baseOpenResult = await baseAttachments.open(request);
      } catch (err) {
        baseOpenError = err instanceof Error ? err.message : String(err);
      }
      try {
        optOpenResult = await optAttachments.open(request);
      } catch (err) {
        optOpenError = err instanceof Error ? err.message : String(err);
      }

      expect(optOpenError).toBe(baseOpenError);
      expect(optOpenResult).toEqual(baseOpenResult);
      if (baseOpenError !== undefined) continue;

      baseAttachments.launched(request.agentId);
      optAttachments.launched(request.agentId);

      // Run 3 rounds of refreshes with restarts, removals, steals, reserved names, and occasional failures.
      let specs = [...initialSpecs];
      for (let round = 0; round < 3; round += 1) {
        const existingNamesSet = new Set<string>();
        for (const spec of specs) {
          for (const tool of spec.tools) existingNamesSet.add(tool.name);
        }
        const candidateNames = [...existingNamesSet, ...toolPool.slice(0, 8)];

        specs = specs
          .filter(() => rng() > 0.08)
          .map((spec) => {
            if (rng() > 0.65) return spec; // unchanged
            const failOpen = rng() < 0.08;
            const nextCount = rng() < 0.1 ? 0 : 1 + Math.floor(rng() * 4);
            return {
              id: spec.id,
              instanceId: `${spec.id}_r${round}_v${Math.floor(rng() * 1000)}`,
              tools: pickTools(nextCount, candidateNames, true),
              failOpen,
            };
          });

        const reservedCount = Math.floor(rng() * 3);
        const reserved = Array.from({ length: reservedCount }, () => {
          const idx = Math.floor(rng() * candidateNames.length);
          return candidateNames[idx]!;
        });

        currentPlugins = makePluginList(specs);
        const options = makeRefreshOptions(request, reserved);

        const baseRefresh = await baseAttachments.refresh(request.agentId, options);
        const optRefresh = await optAttachments.refresh(request.agentId, options);

        expect(optRefresh).toEqual(baseRefresh);
        expect(optAttachments.tools(request.agentId)).toEqual(
          baseAttachments.tools(request.agentId),
        );
        expect(optLog.warnings).toEqual(baseLog.warnings);
      }
    }
  });
});
