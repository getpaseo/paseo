import pino from "pino";
import { describe, expect, test } from "vitest";
import { z } from "zod";

import type { PaseoToolCatalog, PaseoToolDefinition, PaseoToolResult } from "../../tools/types.js";
import {
  handleOmpHostToolRuntimeEvent,
  OmpHostToolRouter,
  serializeOmpHostTools,
  supportsOmpDiscoverableHostTools,
} from "./host-tools.js";
import type { OmpRpcHostToolResult } from "./rpc-types.js";
import { FakeOmp } from "./test-utils/fake-omp.js";

function createCatalog(tools: PaseoToolDefinition[]): PaseoToolCatalog {
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    tools: toolMap,
    getTool: (name) => toolMap.get(name),
    executeTool: async (name, input, context = {}) => {
      const tool = toolMap.get(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      return await tool.handler(input, context);
    },
  };
}

class OmpHostToolHarness {
  private readonly logger = pino({ level: "silent" });
  private resolveControlledResult: ((result: PaseoToolResult) => void) | null = null;
  private controlledSignal: AbortSignal | null = null;
  private resolveControlledStart: (() => void) | null = null;
  private readonly controlledStart = new Promise<void>((resolve) => {
    this.resolveControlledStart = resolve;
  });
  private readonly router: OmpHostToolRouter;

  private constructor(
    private readonly catalog: PaseoToolCatalog,
    private readonly runtimeSession: Awaited<ReturnType<FakeOmp["startSession"]>>,
  ) {
    this.router = new OmpHostToolRouter({
      runtimeSession,
      discoverableHostTools: false,
      catalog,
      logger: this.logger,
    });
  }

  static async withTools(tools: PaseoToolDefinition[]): Promise<OmpHostToolHarness> {
    const omp = new FakeOmp();
    const runtimeSession = await omp.startSession({ cwd: "/workspace/project" });
    return new OmpHostToolHarness(createCatalog(tools), runtimeSession);
  }

  static async cancellable(): Promise<OmpHostToolHarness> {
    let harness: OmpHostToolHarness;
    const tool: PaseoToolDefinition = {
      name: "wait_for_agent",
      description: "Wait for a Paseo agent.",
      handler: async (_input, context) => {
        harness.controlledSignal = context.signal ?? null;
        harness.resolveControlledStart?.();
        return await new Promise<PaseoToolResult>((resolve) => {
          harness.resolveControlledResult = resolve;
        });
      },
    };
    harness = await OmpHostToolHarness.withTools([tool]);
    return harness;
  }

  async call(input: {
    id: string;
    toolCallId: string;
    toolName: string;
    arguments: Record<string, unknown>;
  }): Promise<OmpRpcHostToolResult> {
    const result = this.runtimeSession.nextHostToolResult();
    handleOmpHostToolRuntimeEvent(
      { type: "host_tool_call", ...input },
      this.router,
      this.runtimeSession,
      this.logger,
    );
    return await result;
  }

  startControlledCall(): void {
    handleOmpHostToolRuntimeEvent(
      {
        type: "host_tool_call",
        id: "host-cancel",
        toolCallId: "tool-cancel",
        toolName: "wait_for_agent",
        arguments: { agentId: "child-1" },
      },
      this.router,
      this.runtimeSession,
      this.logger,
    );
  }

  async waitForControlledCall(): Promise<void> {
    await this.controlledStart;
  }

  cancelControlledCall(): void {
    handleOmpHostToolRuntimeEvent(
      { type: "host_tool_cancel", id: "cancel-1", targetId: "host-cancel" },
      this.router,
      this.runtimeSession,
      this.logger,
    );
  }

  completeControlledCall(result: PaseoToolResult): void {
    if (!this.resolveControlledResult) throw new Error("Controlled host tool has not started");
    this.resolveControlledResult(result);
  }

  async waitForIdle(): Promise<void> {
    await this.router.waitForIdle();
  }

  wasControlledCallAborted(): boolean {
    return this.controlledSignal?.aborted === true;
  }

  updates() {
    return this.runtimeSession.hostToolUpdates;
  }

  results() {
    return this.runtimeSession.hostToolResults;
  }

  close(): void {
    this.router.clear();
  }
}

describe("OMP host tools", () => {
  const toolCatalog = () =>
    createCatalog(
      [
        "create_agent",
        "send_agent_prompt",
        "get_agent_status",
        "list_agents",
        "wait_for_agent",
        "speak",
        "browser_list_tabs",
        "create_workspace",
      ].map((name) => ({
        name,
        title: name === "create_agent" ? "Create agent" : undefined,
        description: `The ${name} tool.`,
        inputSchema: { value: z.string().describe("A value.") },
        handler: async () => ({ content: [] }),
      })),
    );

  test("keeps core Paseo tools essential and loads every other tool on demand", () => {
    const loadModes = Object.fromEntries(
      serializeOmpHostTools(toolCatalog(), true).map((tool) => [tool.name, tool.loadMode]),
    );

    expect(loadModes).toEqual({
      create_agent: "essential",
      send_agent_prompt: "essential",
      get_agent_status: "essential",
      list_agents: "essential",
      wait_for_agent: "essential",
      speak: "essential",
      browser_list_tabs: "discoverable",
      create_workspace: "discoverable",
    });
  });

  test("serializes the definition around the load mode", () => {
    expect(serializeOmpHostTools(toolCatalog(), true)[0]).toEqual({
      name: "create_agent",
      label: "Create agent",
      description: "The create_agent tool.",
      loadMode: "essential",
      parameters: expect.objectContaining({ type: "object", required: ["value"] }),
    });
  });

  test("marks every tool essential when OMP cannot load tools on demand", () => {
    const loadModes = serializeOmpHostTools(toolCatalog(), false).map((tool) => tool.loadMode);

    expect(loadModes).toHaveLength(8);
    expect(new Set(loadModes)).toEqual(new Set(["essential"]));
  });

  test.each([
    ["18.18.3", false],
    ["19.0.9", false],
    ["19.1.0", true],
    ["19.8.2", true],
    ["20.0.0", true],
    ["19.2.0-beta.1", true],
    [undefined, false],
    ["unknown", false],
  ])("OMP %s loads host tools on demand: %s", (version, expected) => {
    expect(supportsOmpDiscoverableHostTools(version)).toBe(expected);
  });

  test("routes calls and progress through the typed OMP runtime", async () => {
    const omp = await OmpHostToolHarness.withTools([
      {
        name: "create_agent",
        description: "Create a Paseo agent.",
        handler: async (input, context) => {
          context.sendUpdate?.({ content: [{ type: "text", text: "creating" }] });
          return { content: [], structuredContent: { input, agentId: "child-1" } };
        },
      },
    ]);

    await expect(
      omp.call({
        id: "host-1",
        toolCallId: "tool-1",
        toolName: "create_agent",
        arguments: { initialPrompt: "Inspect the bug" },
      }),
    ).resolves.toEqual({
      type: "host_tool_result",
      id: "host-1",
      result: {
        content: [{ type: "text", text: expect.stringContaining('"agentId":"child-1"') }],
        details: { input: { initialPrompt: "Inspect the bug" }, agentId: "child-1" },
      },
    });
    expect(omp.updates()).toEqual([
      {
        type: "host_tool_update",
        id: "host-1",
        partialResult: { content: [{ type: "text", text: "creating" }] },
      },
    ]);
  });

  test("cancels an in-flight host tool and drops its late result", async () => {
    const omp = await OmpHostToolHarness.cancellable();

    omp.startControlledCall();
    await omp.waitForControlledCall();
    omp.cancelControlledCall();
    omp.completeControlledCall({ content: [{ type: "text", text: "late" }] });
    await omp.waitForIdle();

    expect(omp.wasControlledCallAborted()).toBe(true);
    expect(omp.results()).toEqual([]);
    expect(omp.updates()).toEqual([]);
    omp.close();
  });
});
