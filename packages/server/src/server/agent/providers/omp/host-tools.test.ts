import pino from "pino";
import { describe, expect, test } from "vitest";
import { z } from "zod";

import type { PaseoToolCatalog, PaseoToolDefinition, PaseoToolResult } from "../../tools/types.js";
import {
  handleOmpHostToolRuntimeEvent,
  OmpHostToolRouter,
  serializeOmpHostTools,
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
    this.router = new OmpHostToolRouter({ runtimeSession, catalog, logger: this.logger });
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
  test("marks every caller-scoped Paseo tool essential for direct invocation", () => {
    const catalog = createCatalog([
      {
        name: "create_agent",
        title: "Create agent",
        description: "Create a Paseo agent.",
        inputSchema: { initialPrompt: z.string().describe("Prompt for the new agent.") },
        handler: async () => ({ content: [] }),
      },
      {
        name: "browser_list_tabs",
        description: "List browser tabs.",
        handler: async () => ({ content: [] }),
      },
    ]);

    expect(serializeOmpHostTools(catalog)).toEqual([
      {
        name: "create_agent",
        label: "Create agent",
        description: "Create a Paseo agent.",
        loadMode: "essential",
        parameters: expect.objectContaining({ type: "object", required: ["initialPrompt"] }),
      },
      {
        name: "browser_list_tabs",
        description: "List browser tabs.",
        loadMode: "essential",
        parameters: expect.objectContaining({ type: "object" }),
      },
    ]);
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

  test("handles host tool event dispatch, unknown keys, missing router, and malformed frames", async () => {
    const omp = new FakeOmp();
    const runtimeSession = await omp.startSession({ cwd: "/workspace/project" });
    const debugCalls: unknown[][] = [];
    const logger = {
      debug: (...args: unknown[]) => debugCalls.push(args),
      warn: () => {},
    } as unknown as ReturnType<typeof pino>;

    // Non-host-tool events return false without logging
    for (const nonHost of [
      null,
      undefined,
      "host_tool_call",
      42,
      [],
      { type: 123 },
      { type: "message_update" },
    ]) {
      expect(handleOmpHostToolRuntimeEvent(nonHost, undefined, runtimeSession, logger)).toBe(false);
    }
    expect(debugCalls).toHaveLength(0);

    // Valid call without router sends missing-catalog error result
    expect(
      handleOmpHostToolRuntimeEvent(
        {
          type: "host_tool_call",
          id: "call-no-router",
          toolCallId: "tc-1",
          toolName: "create_agent",
          arguments: { foo: 1 },
          extraField: "allowed",
        },
        undefined,
        runtimeSession,
        logger,
      ),
    ).toBe(true);
    expect(runtimeSession.hostToolResults).toHaveLength(1);
    expect(runtimeSession.hostToolResults[0]).toMatchObject({
      type: "host_tool_result",
      id: "call-no-router",
      isError: true,
    });

    // Valid update logs ignored debug message (not dropped)
    expect(
      handleOmpHostToolRuntimeEvent(
        {
          type: "host_tool_update",
          id: "upd-1",
          partialResult: {
            content: [{ type: "text", text: "working", extra: true }, { type: "image" }],
            details: { pct: 50 },
            isError: false,
            extraResult: 1,
          },
          extraEvent: true,
        },
        undefined,
        runtimeSession,
        logger,
      ),
    ).toBe(true);
    expect(debugCalls.at(-1)).toEqual([
      { id: "upd-1" },
      "Ignoring unexpected inbound OMP host tool update",
    ]);

    // Malformed host tool frames return true and log dropped message
    const malformedFrames = [
      { type: "host_tool_call", id: "c1", toolCallId: "t1", toolName: "n1", arguments: [] },
      { type: "host_tool_call", id: "c2", toolCallId: "t1", toolName: "n1", arguments: null },
      { type: "host_tool_call", id: 1, toolCallId: "t1", toolName: "n1", arguments: {} },
      { type: "host_tool_cancel", id: "x1" },
      { type: "host_tool_cancel", id: 123, targetId: "t1" },
      { type: "host_tool_update", id: "u1", partialResult: null },
      { type: "host_tool_update", id: "u2", partialResult: { content: "bad" } },
      {
        type: "host_tool_update",
        id: "u3",
        partialResult: { content: [{ type: "text", text: 42 }] },
      },
      {
        type: "host_tool_update",
        id: "u4",
        partialResult: { content: [], isError: "true" },
      },
    ];
    for (const frame of malformedFrames) {
      debugCalls.length = 0;
      expect(handleOmpHostToolRuntimeEvent(frame, undefined, runtimeSession, logger)).toBe(true);
      expect(debugCalls).toEqual([[{ event: frame }, "Dropped malformed OMP host tool frame"]]);
    }
  });
});
