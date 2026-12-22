import {
  AgentSideConnection,
  ClientSideConnection,
  PROTOCOL_VERSION,
  ndJsonStream,
  type Agent,
  type Client,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { SpawnedACPProcess } from "./acp-agent.js";
import { TraeACPAgentClient } from "./trae-acp-agent.js";

function createProbeChildStub(): ChildProcessWithoutNullStreams {
  return {
    kill: () => true,
    exitCode: 0,
    signalCode: null,
    once: () => undefined,
  } as unknown as ChildProcessWithoutNullStreams;
}

function createTraeAgent(switches: string[]): Agent {
  let activeModel = "Auto";

  const thinkingByModel: Record<string, { current: string; values: string[] } | null> = {
    Auto: null,
    "Seed-2.2-Turbo": { current: "high", values: ["low", "high"] },
    "DeepSeek-V4.1-Flash-1214": { current: "high", values: ["low", "high", "xhigh"] },
    "Coze-2.2-Turbo": null,
  };

  const buildConfigOptions = (): SessionConfigOption[] => {
    const options: SessionConfigOption[] = [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "default",
        options: [{ value: "default", name: "Workspace Edit" }],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: activeModel,
        options: [
          { value: "Auto", name: "Auto" },
          { value: "Seed-2.2-Turbo", name: "Seed-2.2-Turbo" },
          { value: "DeepSeek-V4.1-Flash-1214", name: "DeepSeek-V4.1-Flash-1214" },
          { value: "Coze-2.2-Turbo", name: "Coze-2.2-Turbo" },
        ],
      },
    ];
    const thinking = thinkingByModel[activeModel];
    if (thinking) {
      options.push({
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        type: "select",
        currentValue: thinking.current,
        options: thinking.values.map((value) => ({
          value,
          name: value[0]!.toUpperCase() + value.slice(1),
        })),
      });
    }
    return options;
  };

  return {
    async initialize() {
      return { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} };
    },
    async newSession() {
      activeModel = "Auto";
      return {
        sessionId: "trae-session-1",
        // Matches TRAE CLI 0.225.0: legacy flattened models alongside configOptions base models.
        models: {
          currentModelId: "auto",
          availableModels: [
            { modelId: "auto", name: "Auto" },
            { modelId: "doubao-seed-2.2-turbo/low", name: "Seed-2.2-Turbo (low)" },
            { modelId: "doubao-seed-2.2-turbo/high", name: "Seed-2.2-Turbo (high)" },
          ],
        },
        configOptions: buildConfigOptions(),
      };
    },
    async setSessionConfigOption({ configId, value }) {
      if (configId === "model") {
        switches.push(value);
        activeModel = value;
      }
      return { configOptions: buildConfigOptions() };
    },
    async prompt() {
      throw new Error("Catalog discovery must not send a prompt");
    },
    async authenticate() {},
    async cancel() {},
  };
}

function summarizeModelThinking(model: {
  id: string;
  isDefault?: boolean;
  thinkingOptions?: Array<{ id: string }>;
  defaultThinkingOptionId?: string;
}) {
  return {
    id: model.id,
    isDefault: model.isDefault,
    thinking: model.thinkingOptions?.map((option) => option.id),
    defaultThinkingOptionId: model.defaultThinkingOptionId,
  };
}

function createTraeClient(agent: Agent): {
  client: TraeACPAgentClient;
  getAgentConnection: () => AgentSideConnection | undefined;
} {
  let agentConnection: AgentSideConnection | undefined;
  class TestTraeACPAgentClient extends TraeACPAgentClient {
    protected override async spawnProcess(
      _launchEnv?: Record<string, string>,
      spawnOptions?: { client?: Client },
    ): Promise<SpawnedACPProcess> {
      const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
      const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
      agentConnection = new AgentSideConnection(
        () => agent,
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      );
      const client = spawnOptions?.client ?? this.buildProbeClient();
      const connection = new ClientSideConnection(
        () => client,
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      );
      const initialize = await connection.initialize({ protocolVersion: PROTOCOL_VERSION });
      return { child: createProbeChildStub(), connection, initialize };
    }

    protected override async closeProbe(): Promise<void> {}
  }

  const client = new TestTraeACPAgentClient({
    logger: createTestLogger(),
    command: ["traecli", "acp", "serve"],
    providerId: "traecli",
    label: "TRAE CLI",
  });
  return { client, getAgentConnection: () => agentConnection };
}

describe("TraeACPAgentClient per-model thinking discovery", () => {
  test("discovers per-model thinking options when session/new opens on Auto without thought_level", async () => {
    const switches: string[] = [];
    const { client, getAgentConnection } = createTraeClient(createTraeAgent(switches));

    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/acp-trae-thinking",
      force: false,
    });

    expect(switches).toEqual([
      "Seed-2.2-Turbo",
      "DeepSeek-V4.1-Flash-1214",
      "Coze-2.2-Turbo",
      "Auto",
    ]);
    expect(catalog.models.map(summarizeModelThinking)).toEqual([
      { id: "Auto", isDefault: true, thinking: undefined, defaultThinkingOptionId: undefined },
      {
        id: "Seed-2.2-Turbo",
        isDefault: false,
        thinking: ["low", "high"],
        defaultThinkingOptionId: "high",
      },
      {
        id: "DeepSeek-V4.1-Flash-1214",
        isDefault: false,
        thinking: ["low", "high", "xhigh"],
        defaultThinkingOptionId: "high",
      },
      {
        id: "Coze-2.2-Turbo",
        isDefault: false,
        thinking: undefined,
        defaultThinkingOptionId: undefined,
      },
    ]);
    expect(getAgentConnection()?.signal.aborted).toBe(false);
  });

  test("honors explicit probeModelThinking: false opt-out", async () => {
    const switches: string[] = [];
    const { client } = createTraeClient(createTraeAgent(switches));

    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/acp-trae-opt-out",
      force: false,
      providerOptions: { probeModelThinking: false },
    });

    expect(switches).toEqual([]);
    expect(catalog.models.map((model) => model.id)).toEqual([
      "Auto",
      "Seed-2.2-Turbo",
      "DeepSeek-V4.1-Flash-1214",
      "Coze-2.2-Turbo",
    ]);
    expect(
      catalog.models.find((model) => model.id === "Seed-2.2-Turbo")?.thinkingOptions,
    ).toBeUndefined();
  });
});
