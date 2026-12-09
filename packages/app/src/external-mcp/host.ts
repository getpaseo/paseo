import { useSyncExternalStore } from "react";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  createExternalMcpModel,
  type ExternalMcpClient,
  type ExternalMcpModel,
  type ExternalMcpState,
} from "./model";

const models = new Map<string, ExternalMcpModel>();

/** The one External MCP model for a host. It observes the host only while subscribed. */
export function externalMcpModelFor(serverId: string): ExternalMcpModel {
  let model = models.get(serverId);
  if (!model) {
    const runtime = getHostRuntimeStore();
    model = createExternalMcpModel({
      // The daemon client implements more than this; the model needs only External MCP calls.
      getClient: (): ExternalMcpClient | null => runtime.getSnapshot(serverId)?.client ?? null,
      subscribe: (listener) => runtime.subscribe(serverId, listener),
    });
    models.set(serverId, model);
  }
  return model;
}

export function useExternalMcp(model: ExternalMcpModel): ExternalMcpState {
  return useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
}
