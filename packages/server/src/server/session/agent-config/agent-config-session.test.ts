import { describe, expect, test } from "vitest";
import pino from "pino";
import {
  AgentConfigSession,
  type AgentConfigOperations,
  type AgentConfigSessionHost,
} from "./agent-config-session.js";
import type { AgentProviderNotice } from "../../agent/agent-sdk-types.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import { SessionDelivery } from "../owned-subscriptions/index.js";

class FakeAgentConfigOperations implements AgentConfigOperations {
  readonly loadedAgentIds: string[] = [];
  readonly modeCalls: Array<{ agentId: string; modeId: string }> = [];
  readonly modelCalls: Array<{ agentId: string; modelId: string | null }> = [];
  readonly optionsCalls: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
  readonly thinkingCalls: Array<{ agentId: string; thinkingOptionId: string | null }> = [];
  readonly adoptProfileCalls: Array<{ agentId: string; profileId: string }> = [];
  /** Cross-operation ordering, which the per-operation arrays above cannot show. */
  readonly callLog: string[] = [];
  modeNotice: AgentProviderNotice | null = null;
  thinkingNotice: AgentProviderNotice | null = null;
  loadFailure: Error | null = null;
  failWith: Error | null = null;

  async ensureLoaded(agentId: string): Promise<void> {
    this.loadedAgentIds.push(agentId);
    if (this.loadFailure) throw this.loadFailure;
  }

  async setMode(agentId: string, modeId: string): Promise<AgentProviderNotice | null> {
    this.modeCalls.push({ agentId, modeId });
    this.callLog.push("mode");
    if (this.failWith) throw this.failWith;
    return this.modeNotice;
  }

  async setModel(agentId: string, modelId: string | null): Promise<void> {
    this.modelCalls.push({ agentId, modelId });
    this.callLog.push("model");
    if (this.failWith) throw this.failWith;
  }

  async setOptions(agentId: string, patch: Record<string, unknown>): Promise<void> {
    this.optionsCalls.push({ agentId, patch });
    this.callLog.push("options");
    if (this.failWith) throw this.failWith;
  }

  async setThinking(
    agentId: string,
    thinkingOptionId: string | null,
  ): Promise<AgentProviderNotice | null> {
    this.thinkingCalls.push({ agentId, thinkingOptionId });
    this.callLog.push("thinking");
    if (this.failWith) throw this.failWith;
    return this.thinkingNotice;
  }

  async adoptProfile(agentId: string, profileId: string): Promise<void> {
    this.adoptProfileCalls.push({ agentId, profileId });
    this.callLog.push("profile");
    if (this.failWith) throw this.failWith;
  }
}

function makeSubsystem() {
  const emitted: SessionOutboundMessage[] = [];
  const operations = new FakeAgentConfigOperations();
  const host: AgentConfigSessionHost = { emit: (msg) => emitted.push(msg) };
  const subsystem = new AgentConfigSession({
    host,
    operations,
    logger: pino({ level: "silent" }),
  });
  return { subsystem, emitted, operations };
}

describe("AgentConfigSession", () => {
  test("set mode: forwards the args and emits an accepted response carrying the notice", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.modeNotice = { type: "info", message: "Switched to plan mode" };

    await subsystem.handleSetAgentModeRequest({
      type: "set_agent_mode_request",
      agentId: "agent-1",
      modeId: "plan",
      requestId: "req-1",
    });

    expect(operations.modeCalls).toEqual([{ agentId: "agent-1", modeId: "plan" }]);
    expect(operations.loadedAgentIds).toEqual(["agent-1"]);
    expect(emitted).toEqual([
      {
        type: "set_agent_mode_response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice: { type: "info", message: "Switched to plan mode" },
        },
      },
    ]);
  });

  test("set mode: a failed mutation emits the activity_log error frame before the rejected response", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.failWith = new Error("mode boom");

    await subsystem.handleSetAgentModeRequest({
      type: "set_agent_mode_request",
      agentId: "agent-1",
      modeId: "plan",
      requestId: "req-1",
    });

    expect(emitted.map((m) => m.type)).toEqual(["activity_log", "set_agent_mode_response"]);
    expect(emitted[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent mode: mode boom",
      },
    });
    expect(emitted[1]).toEqual({
      type: "set_agent_mode_response",
      payload: { requestId: "req-1", agentId: "agent-1", accepted: false, error: "mode boom" },
    });
  });

  test("set mode: a failed load rejects without mutating the closed agent", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.loadFailure = new Error("agent is archived");

    await subsystem.handleSetAgentModeRequest({
      type: "set_agent_mode_request",
      agentId: "agent-1",
      modeId: "plan",
      requestId: "req-1",
    });

    expect(operations.loadedAgentIds).toEqual(["agent-1"]);
    expect(operations.modeCalls).toEqual([]);
    expect(emitted.map((message) => message.type)).toEqual([
      "activity_log",
      "set_agent_mode_response",
    ]);
    expect(emitted[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent mode: agent is archived",
      },
    });
    expect(emitted[1]).toEqual({
      type: "set_agent_mode_response",
      payload: {
        requestId: "req-1",
        agentId: "agent-1",
        accepted: false,
        error: "agent is archived",
      },
    });
  });

  test("set model: emits an accepted response with no notice", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();

    await subsystem.handleSetAgentModelRequest({
      type: "set_agent_model_request",
      agentId: "agent-1",
      modelId: "claude-opus-4-8",
      requestId: "req-1",
    });

    expect(operations.modelCalls).toEqual([{ agentId: "agent-1", modelId: "claude-opus-4-8" }]);
    expect(emitted).toEqual([
      {
        type: "set_agent_model_response",
        payload: { requestId: "req-1", agentId: "agent-1", accepted: true, error: null },
      },
    ]);
  });

  test("set model: a failed mutation reports the model-specific failure text", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.failWith = new Error("model boom");

    await subsystem.handleSetAgentModelRequest({
      type: "set_agent_model_request",
      agentId: "agent-1",
      modelId: "claude-opus-4-8",
      requestId: "req-1",
    });

    expect(emitted.map((m) => m.type)).toEqual(["activity_log", "set_agent_model_response"]);
    expect(emitted[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent model: model boom",
      },
    });
    expect(emitted[1]).toEqual({
      type: "set_agent_model_response",
      payload: { requestId: "req-1", agentId: "agent-1", accepted: false, error: "model boom" },
    });
  });

  test("set feature: maps the feature value to a one-key options patch and emits an accepted response with no notice", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();

    await subsystem.handleSetAgentFeatureRequest({
      type: "set_agent_feature_request",
      agentId: "agent-1",
      featureId: "web_search",
      value: true,
      requestId: "req-1",
    });

    expect(operations.optionsCalls).toEqual([{ agentId: "agent-1", patch: { web_search: true } }]);
    expect(emitted).toEqual([
      {
        type: "set_agent_feature_response",
        payload: { requestId: "req-1", agentId: "agent-1", accepted: true, error: null },
      },
    ]);
  });

  test("set feature: a failed mutation reports the feature-specific failure text", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.failWith = new Error("feature boom");

    await subsystem.handleSetAgentFeatureRequest({
      type: "set_agent_feature_request",
      agentId: "agent-1",
      featureId: "web_search",
      value: true,
      requestId: "req-1",
    });

    expect(emitted.map((m) => m.type)).toEqual(["activity_log", "set_agent_feature_response"]);
    expect(emitted[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent feature: feature boom",
      },
    });
    expect(emitted[1]).toEqual({
      type: "set_agent_feature_response",
      payload: { requestId: "req-1", agentId: "agent-1", accepted: false, error: "feature boom" },
    });
  });

  test("set thinking: forwards the args and emits an accepted response carrying the notice", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.thinkingNotice = { type: "warning", message: "Thinking budget reduced" };

    await subsystem.handleSetAgentThinkingRequest({
      type: "set_agent_thinking_request",
      agentId: "agent-1",
      thinkingOptionId: "high",
      requestId: "req-1",
    });

    expect(operations.thinkingCalls).toEqual([{ agentId: "agent-1", thinkingOptionId: "high" }]);
    expect(emitted).toEqual([
      {
        type: "set_agent_thinking_response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice: { type: "warning", message: "Thinking budget reduced" },
        },
      },
    ]);
  });

  test("set thinking: a failed mutation reports the thinking-specific failure text", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.failWith = new Error("thinking boom");

    await subsystem.handleSetAgentThinkingRequest({
      type: "set_agent_thinking_request",
      agentId: "agent-1",
      thinkingOptionId: "high",
      requestId: "req-1",
    });

    expect(emitted.map((m) => m.type)).toEqual(["activity_log", "set_agent_thinking_response"]);
    expect(emitted[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to set agent thinking option: thinking boom",
      },
    });
    expect(emitted[1]).toEqual({
      type: "set_agent_thinking_response",
      payload: { requestId: "req-1", agentId: "agent-1", accepted: false, error: "thinking boom" },
    });
  });

  test("apply: sets model before thinking and options last, in one accepted response", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: {
        modelId: "opus-5",
        modeId: "plan",
        thinkingOptionId: "high",
        options: { webSearch: true },
      },
      requestId: "req-1",
    });

    expect(operations.callLog).toEqual(["model", "mode", "thinking", "options"]);
    expect(operations.modelCalls).toEqual([{ agentId: "agent-1", modelId: "opus-5" }]);
    expect(operations.modeCalls).toEqual([{ agentId: "agent-1", modeId: "plan" }]);
    expect(operations.thinkingCalls).toEqual([{ agentId: "agent-1", thinkingOptionId: "high" }]);
    expect(operations.optionsCalls).toEqual([{ agentId: "agent-1", patch: { webSearch: true } }]);
    expect(operations.loadedAgentIds).toEqual(["agent-1"]);
    expect(emitted).toEqual([
      {
        type: "agent.config.apply.response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice: null,
        },
      },
    ]);
  });

  test("apply: passes an options patch through, null included, in one call", async () => {
    const { subsystem, operations } = makeSubsystem();

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: { options: { fast_mode: true, service_tier: null } },
      requestId: "req-1",
    });

    expect(operations.optionsCalls).toEqual([
      { agentId: "agent-1", patch: { fast_mode: true, service_tier: null } },
    ]);
  });

  test("apply: folds legacy featureValues into the options patch, options winning", async () => {
    const { subsystem, operations } = makeSubsystem();

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: {
        featureValues: { fast_mode: true, service_tier: "fast" },
        options: { fast_mode: false },
      },
      requestId: "req-1",
    });

    expect(operations.optionsCalls).toEqual([
      { agentId: "agent-1", patch: { fast_mode: false, service_tier: "fast" } },
    ]);
  });

  test("apply: leaves omitted fields alone", async () => {
    const { subsystem, operations } = makeSubsystem();

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: { modelId: "haiku-4.5" },
      requestId: "req-1",
    });

    expect(operations.callLog).toEqual(["model"]);
  });

  test("apply: clears model and thinking when they are explicitly null", async () => {
    const { subsystem, operations } = makeSubsystem();

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: { modelId: null, thinkingOptionId: null },
      requestId: "req-1",
    });

    expect(operations.modelCalls).toEqual([{ agentId: "agent-1", modelId: null }]);
    expect(operations.thinkingCalls).toEqual([{ agentId: "agent-1", thinkingOptionId: null }]);
  });

  test("apply: reports the first notice and still runs the rest of the bundle", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.modeNotice = { type: "info", message: "Switched to plan mode" };
    operations.thinkingNotice = { type: "warning", message: "Thinking budget reduced" };

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: { modeId: "plan", thinkingOptionId: "high", options: { webSearch: true } },
      requestId: "req-1",
    });

    expect(operations.callLog).toEqual(["mode", "thinking", "options"]);
    expect(emitted).toEqual([
      {
        type: "agent.config.apply.response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice: { type: "info", message: "Switched to plan mode" },
        },
      },
    ]);
  });

  test("apply: a mid-bundle failure rejects and leaves the earlier steps applied", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.failWith = new Error("apply boom");

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: { modelId: "opus-5", modeId: "plan" },
      requestId: "req-1",
    });

    expect(operations.callLog).toEqual(["model"]);
    expect(emitted.map((m) => m.type)).toEqual(["activity_log", "agent.config.apply.response"]);
    expect(emitted[0]).toEqual({
      type: "activity_log",
      payload: {
        id: expect.any(String),
        timestamp: expect.any(Date),
        type: "error",
        content: "Failed to apply agent config: apply boom",
      },
    });
    expect(emitted[1]).toEqual({
      type: "agent.config.apply.response",
      payload: { requestId: "req-1", agentId: "agent-1", accepted: false, error: "apply boom" },
    });
  });

  test("keeps SessionDelivery request active until queued live agent updates flush before replying", async () => {
    const delivered: Array<SessionOutboundMessage["type"]> = [];
    const socket = {};
    const delivery = new SessionDelivery((_source, message) => {
      delivered.push(message.type);
    });
    delivery.attach(socket, true);

    let releaseAgentUpdate!: () => void;
    const pendingAgentUpdate = new Promise<void>((resolve) => {
      releaseAgentUpdate = resolve;
    });
    const operations = new FakeAgentConfigOperations();
    const subsystem = new AgentConfigSession({
      host: {
        emit: (msg) => {
          delivery.reply(msg);
        },
        runAfterAgentUpdates: async (_agentId, action) => {
          await pendingAgentUpdate;
          action();
        },
      },
      operations,
      logger: pino({ level: "silent" }),
    });

    const request: Extract<SessionInboundMessage, { type: "set_agent_thinking_request" }> = {
      type: "set_agent_thinking_request",
      agentId: "agent-1",
      thinkingOptionId: "high",
      requestId: "req-1",
    };
    let settled = false;
    const runRequest = () => subsystem.handleSetAgentThinkingRequest(request);
    const pendingRequest = delivery.request(socket, request, runRequest).finally(() => {
      settled = true;
    });

    // Wait for ensureLoaded + setThinking to reach runAfterAgentUpdates.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(delivered).toEqual([]);

    // Emit the queued agent_update, then let the deferred reply run while the request is still active.
    delivered.push("agent_update");
    releaseAgentUpdate();
    await pendingRequest;

    expect(settled).toBe(true);
    expect(delivered).toEqual(["agent_update", "set_agent_thinking_response"]);
  });

  test("apply: adopts profileId last after all config steps succeed", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: {
        modelId: "opus-5",
        modeId: "plan",
        thinkingOptionId: "high",
        options: { fast_mode: true },
        profileId: "dev",
      },
      requestId: "req-1",
    });

    expect(operations.callLog).toEqual(["model", "mode", "thinking", "options", "profile"]);
    expect(operations.adoptProfileCalls).toEqual([{ agentId: "agent-1", profileId: "dev" }]);
    expect(emitted).toEqual([
      {
        type: "agent.config.apply.response",
        payload: {
          requestId: "req-1",
          agentId: "agent-1",
          accepted: true,
          error: null,
          notice: null,
        },
      },
    ]);
  });

  test("apply: does not adopt profileId when an earlier bundle step fails", async () => {
    const { subsystem, operations } = makeSubsystem();
    operations.failWith = new Error("model rejected");

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: {
        modelId: "opus-5",
        modeId: "plan",
        profileId: "dev",
      },
      requestId: "req-1",
    });

    expect(operations.callLog).toEqual(["model"]);
    expect(operations.adoptProfileCalls).toEqual([]);
  });
});
