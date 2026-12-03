import equal from "fast-deep-equal";
import type {
  AgentProvider,
  AgentProviderNotice,
  ProviderOptions,
} from "@getpaseo/protocol/agent-types";
import type { AgentConfigApply } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createEntityMutationQueue, type EntitySlotPatch } from "@/runtime/entity-mutation-queue";
import { getSessionAgentBase, useSessionStore, type Agent } from "@/stores/session-store";

interface AgentTarget {
  serverId: string;
  agentId: string;
  expectedProvider?: AgentProvider;
}

const KEY_SEP = "\0";
const clientIds = new WeakMap<DaemonClient, number>();
let nextClientId = 0;

function entityKey(serverId: string, agentId: string): string {
  return `${serverId}${KEY_SEP}${agentId}`;
}

function splitEntityKey(key: string): { serverId: string; agentId: string } {
  const sep = key.indexOf(KEY_SEP);
  return { serverId: key.slice(0, sep), agentId: key.slice(sep + 1) };
}

function getClientId(client: DaemonClient): number {
  let id = clientIds.get(client);
  if (id === undefined) {
    id = ++nextClientId;
    clientIds.set(client, id);
  }
  return id;
}

const queue = createEntityMutationQueue<Agent>({
  setOverlay(key, apply) {
    const { serverId, agentId } = splitEntityKey(key);
    useSessionStore.getState().setAgentOverlay(serverId, agentId, apply);
  },
  getBase(key) {
    const { serverId, agentId } = splitEntityKey(key);
    const agent = getSessionAgentBase(serverId, agentId);
    return agent && agent.archivedAt == null ? agent : null;
  },
  subscribeBase(listener) {
    return useSessionStore.subscribe(listener);
  },
  getEpoch(key) {
    const { serverId, agentId } = splitEntityKey(key);
    const session = useSessionStore.getState().sessions[serverId];
    const agent = getSessionAgentBase(serverId, agentId);
    if (!session?.client || !agent || agent.archivedAt != null) return null;
    return `${getClientId(session.client)}:${agent.provider}`;
  },
});

function requireClient(serverId: string): DaemonClient | null {
  return useSessionStore.getState().sessions[serverId]?.client ?? null;
}

function hostNotConnected(): Promise<never> {
  return Promise.reject(new Error("The host is not connected."));
}

function providerGuard(expectedProvider?: AgentProvider) {
  return expectedProvider ? { expectedProvider } : undefined;
}

function modelPatch(modelId: string | null, baseBefore: Agent | null): EntitySlotPatch<Agent> {
  const beforeModel = baseBefore?.runtimeInfo?.model ?? baseBefore?.model ?? null;
  return {
    slot: "model",
    apply: (agent) => ({
      ...agent,
      model: modelId,
      ...(agent.runtimeInfo ? { runtimeInfo: { ...agent.runtimeInfo, model: modelId } } : {}),
    }),
    isSynced: (base) => {
      const actual = base.runtimeInfo?.model ?? base.model ?? null;
      if (modelId === null) return actual === null && base.model === null;
      return (
        base.runtimeInfo?.model === modelId || base.model === modelId || actual !== beforeModel
      );
    },
  };
}

function modePatch(modeId: string): EntitySlotPatch<Agent> {
  return {
    slot: "mode",
    apply: (agent) => ({
      ...agent,
      currentModeId: modeId,
      ...(agent.runtimeInfo ? { runtimeInfo: { ...agent.runtimeInfo, modeId } } : {}),
    }),
    isSynced: (base) => base.currentModeId === modeId || base.runtimeInfo?.modeId === modeId,
  };
}

function thinkingPatch(thinkingOptionId: string | null): EntitySlotPatch<Agent> {
  return {
    slot: "thinking",
    apply: (agent) => ({
      ...agent,
      thinkingOptionId,
      ...(agent.runtimeInfo ? { runtimeInfo: { ...agent.runtimeInfo, thinkingOptionId } } : {}),
    }),
    isSynced: (base) => {
      const actual = base.runtimeInfo?.thinkingOptionId ?? base.thinkingOptionId ?? null;
      if (thinkingOptionId === null || thinkingOptionId === "default") {
        return actual === null || actual === "default";
      }
      return (
        base.runtimeInfo?.thinkingOptionId === thinkingOptionId ||
        base.thinkingOptionId === thinkingOptionId
      );
    },
  };
}

function optionPatch(key: string, value: unknown): EntitySlotPatch<Agent> {
  return {
    slot: `option:${key}`,
    apply: (agent) => {
      const options: ProviderOptions = { ...agent.options };
      if (value === null) delete options[key];
      else options[key] = value;
      return { ...agent, options };
    },
    isSynced: (base) => {
      const actual = base.options?.[key];
      return value === null ? actual === undefined || actual === null : equal(actual, value);
    },
  };
}

export async function setLiveAgentModel(
  input: AgentTarget & { modelId: string | null },
): Promise<boolean> {
  const client = requireClient(input.serverId);
  if (!client) return hostNotConnected();
  const baseBefore = getSessionAgentBase(input.serverId, input.agentId);
  const outcome = await queue.write({
    entityKey: entityKey(input.serverId, input.agentId),
    patches: [modelPatch(input.modelId, baseBefore)],
    barrier: true,
    send: () =>
      client.setAgentModel(input.agentId, input.modelId, providerGuard(input.expectedProvider)),
  });
  return outcome.status === "applied";
}

export async function setLiveAgentMode(
  input: AgentTarget & { modeId: string },
): Promise<AgentProviderNotice | null> {
  const client = requireClient(input.serverId);
  if (!client) return hostNotConnected();
  const outcome = await queue.write({
    entityKey: entityKey(input.serverId, input.agentId),
    patches: [modePatch(input.modeId)],
    send: () =>
      client.setAgentMode(input.agentId, input.modeId, providerGuard(input.expectedProvider)),
  });
  return outcome.status === "applied" ? outcome.result : null;
}

export async function setLiveAgentThinkingOption(
  input: AgentTarget & { thinkingOptionId: string | null },
): Promise<AgentProviderNotice | null> {
  const client = requireClient(input.serverId);
  if (!client) return hostNotConnected();
  const outcome = await queue.write({
    entityKey: entityKey(input.serverId, input.agentId),
    patches: [thinkingPatch(input.thinkingOptionId)],
    send: () =>
      client.setAgentThinkingOption(
        input.agentId,
        input.thinkingOptionId,
        providerGuard(input.expectedProvider),
      ),
  });
  return outcome.status === "applied" ? outcome.result : null;
}

export async function setLiveAgentOptions(
  input: AgentTarget & { patch: ProviderOptions },
): Promise<AgentProviderNotice | null> {
  const entries = Object.entries(input.patch);
  if (entries.length === 0) return null;
  const client = requireClient(input.serverId);
  if (!client) return hostNotConnected();
  const outcome = await queue.write({
    entityKey: entityKey(input.serverId, input.agentId),
    patches: entries.map(([key, value]) => optionPatch(key, value)),
    send: () =>
      client.setAgentOptions(input.agentId, input.patch, providerGuard(input.expectedProvider)),
  });
  return outcome.status === "applied" ? outcome.result : null;
}

export async function applyLiveAgentConfig(
  input: AgentTarget & { config: AgentConfigApply },
): Promise<AgentProviderNotice | null> {
  const client = requireClient(input.serverId);
  if (!client) return hostNotConnected();
  const baseBefore = getSessionAgentBase(input.serverId, input.agentId);
  const patches: EntitySlotPatch<Agent>[] = [];
  if (input.config.modelId !== undefined)
    patches.push(modelPatch(input.config.modelId, baseBefore));
  if (input.config.modeId !== undefined) patches.push(modePatch(input.config.modeId));
  if (input.config.thinkingOptionId !== undefined) {
    patches.push(thinkingPatch(input.config.thinkingOptionId));
  }
  const mergedOptions = { ...input.config.featureValues, ...input.config.options };
  for (const [key, value] of Object.entries(mergedOptions)) {
    patches.push(optionPatch(key, value));
  }
  const outcome = await queue.write({
    entityKey: entityKey(input.serverId, input.agentId),
    patches,
    barrier: true,
    send: () =>
      client.applyAgentConfig(input.agentId, input.config, providerGuard(input.expectedProvider)),
  });
  return outcome.status === "applied" ? outcome.result : null;
}

export function clearLiveAgentMutationsForServer(serverId: string): void {
  queue.clearPrefix(`${serverId}${KEY_SEP}`);
}
