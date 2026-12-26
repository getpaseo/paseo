import { describe, expect, test } from "vitest";
import pino from "pino";
import {
  AgentConfigSession,
  type AgentConfigMutationOptions,
  type AgentConfigOperations,
  type AgentConfigSessionHost,
} from "./agent-config-session.js";
import type { AgentConfigPatch } from "../../agent/agent-manager.js";
import type { AgentProviderNotice } from "../../agent/agent-sdk-types.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import { SessionDelivery } from "../owned-subscriptions/index.js";

class FakeAgentConfigOperations implements AgentConfigOperations {
  readonly calls: Array<{
    agentId: string;
    patch: AgentConfigPatch;
    options?: AgentConfigMutationOptions;
  }> = [];
  notice: AgentProviderNotice | null = null;
  failWith: Error | null = null;

  async applyConfig(
    agentId: string,
    patch: AgentConfigPatch,
    options?: AgentConfigMutationOptions,
  ): Promise<AgentProviderNotice | null> {
    this.calls.push({ agentId, patch, ...(options ? { options } : {}) });
    if (this.failWith) throw this.failWith;
    return this.notice;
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
  test("set mode: forwards the patch and emits an accepted response carrying the notice", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.notice = { type: "info", message: "Switched to plan mode" };

    await subsystem.handleSetAgentModeRequest({
      type: "set_agent_mode_request",
      agentId: "agent-1",
      modeId: "plan",
      requestId: "req-1",
    });

    expect(operations.calls).toEqual([{ agentId: "agent-1", patch: { modeId: "plan" } }]);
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

  test("set model: forwards the patch and emits an accepted response with no notice", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.notice = { type: "info", message: "ignored" };

    await subsystem.handleSetAgentModelRequest({
      type: "set_agent_model_request",
      agentId: "agent-1",
      modelId: "claude-opus-4-8",
      requestId: "req-1",
    });

    expect(operations.calls).toEqual([
      { agentId: "agent-1", patch: { modelId: "claude-opus-4-8" } },
    ]);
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

    expect(operations.calls).toEqual([
      { agentId: "agent-1", patch: { options: { web_search: true } } },
    ]);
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

  test("set thinking: forwards the patch and emits an accepted response carrying the notice", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.notice = { type: "warning", message: "Thinking budget reduced" };

    await subsystem.handleSetAgentThinkingRequest({
      type: "set_agent_thinking_request",
      agentId: "agent-1",
      thinkingOptionId: "high",
      requestId: "req-1",
    });

    expect(operations.calls).toEqual([{ agentId: "agent-1", patch: { thinkingOptionId: "high" } }]);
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

  test("apply: forwards the bundle patch in one call with notice and emits an accepted response", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.notice = { type: "info", message: "Switched to plan mode" };

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: {
        modelId: "opus-5",
        modeId: "plan",
        thinkingOptionId: "high",
        options: { webSearch: true },
      },
      expectedProvider: "claude",
      requestId: "req-1",
    });

    expect(operations.calls).toEqual([
      {
        agentId: "agent-1",
        patch: {
          modelId: "opus-5",
          modeId: "plan",
          thinkingOptionId: "high",
          options: { webSearch: true },
        },
        options: { expectedProvider: "claude" },
      },
    ]);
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

  test("apply: passes an options patch through, null included", async () => {
    const { subsystem, operations } = makeSubsystem();

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: { options: { fast_mode: true, service_tier: null } },
      requestId: "req-1",
    });

    expect(operations.calls).toEqual([
      { agentId: "agent-1", patch: { options: { fast_mode: true, service_tier: null } } },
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

    expect(operations.calls).toEqual([
      { agentId: "agent-1", patch: { options: { fast_mode: false, service_tier: "fast" } } },
    ]);
  });

  test("apply: omits undefined fields and preserves explicit null clears", async () => {
    const { subsystem, operations } = makeSubsystem();

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: { modelId: null, thinkingOptionId: null },
      requestId: "req-1",
    });

    expect(operations.calls).toEqual([
      { agentId: "agent-1", patch: { modelId: null, thinkingOptionId: null } },
    ]);
  });

  test("apply: a failure emits activity_log error before the rejected response", async () => {
    const { subsystem, emitted, operations } = makeSubsystem();
    operations.failWith = new Error("apply boom");

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: { modelId: "opus-5", modeId: "plan" },
      requestId: "req-1",
    });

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

    // Wait for applyConfig to reach runAfterAgentUpdates.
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

  test("apply: forwards profileId in the same patch as the other config fields", async () => {
    const { subsystem, operations } = makeSubsystem();

    await subsystem.handleAgentConfigApplyRequest({
      type: "agent.config.apply.request",
      agentId: "agent-1",
      config: { modelId: "opus-5", profileId: "dev" },
      requestId: "req-1",
    });

    expect(operations.calls).toEqual([
      { agentId: "agent-1", patch: { modelId: "opus-5", profileId: "dev" } },
    ]);
  });
});
