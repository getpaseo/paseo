import { useSyncExternalStore } from "react";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  createMcpServerModel,
  type McpServerClient,
  type McpServerModel,
  type McpServerState,
} from "./model";

const models = new Map<string, McpServerModel>();

/** The one MCP Server model for a host. It observes the host only while subscribed. */
export function mcpServerModelFor(serverId: string): McpServerModel {
  let model = models.get(serverId);
  if (!model) {
    const runtime = getHostRuntimeStore();
    model = createMcpServerModel({
      // The daemon client implements more than this; the model needs only MCP Server calls.
      getClient: (): McpServerClient | null => runtime.getSnapshot(serverId)?.client ?? null,
      subscribe: (listener) => runtime.subscribe(serverId, listener),
    });
    models.set(serverId, model);
  }
  return model;
}

export function useMcpServer(model: McpServerModel): McpServerState {
  return useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
}
