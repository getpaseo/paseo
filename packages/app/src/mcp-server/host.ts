import { useSyncExternalStore } from "react";
import {
  getHostRuntimeStore,
  isHostRuntimeConnected,
  useHostRuntimeStore,
  type HostRuntimeStore,
} from "@/runtime/host-runtime";
import {
  createMcpServerModel,
  type McpServerClient,
  type McpServerModel,
  type McpServerState,
} from "./model";

const modelsByRuntime = new WeakMap<HostRuntimeStore, Map<string, McpServerModel>>();

function runtimeModels(runtime: HostRuntimeStore): Map<string, McpServerModel> {
  let models = modelsByRuntime.get(runtime);
  if (!models) {
    models = new Map();
    modelsByRuntime.set(runtime, models);
  }
  return models;
}

/**
 * The one MCP Server model for a host within a runtime store. It observes the host only while
 * subscribed and is evicted when the host is removed from the runtime.
 */
export function mcpServerModelFor(
  serverId: string,
  runtime: HostRuntimeStore = getHostRuntimeStore(),
): McpServerModel {
  const models = runtimeModels(runtime);
  let model = models.get(serverId);
  if (!model) {
    let seenHost = runtime.getSnapshot(serverId) != null;
    model = createMcpServerModel({
      hasHost: () => runtime.getSnapshot(serverId) != null,
      // The daemon client implements more than this; the model needs only MCP Server calls.
      getClient: (): McpServerClient | null => {
        const snapshot = runtime.getSnapshot(serverId);
        return snapshot && isHostRuntimeConnected(snapshot) ? snapshot.client : null;
      },
      getConnectionEpoch: () => runtime.getSnapshot(serverId)?.connectionEpoch ?? 0,
      subscribe: (listener) => runtime.subscribe(serverId, listener),
    });
    models.set(serverId, model);
    const stopWatchingHost = runtime.subscribe(serverId, () => {
      if (runtime.getSnapshot(serverId) != null) {
        seenHost = true;
        return;
      }
      if (seenHost && models.get(serverId) === model) {
        models.delete(serverId);
        stopWatchingHost();
      }
    });
  }
  return model;
}

export function useMcpServerModel(serverId: string): McpServerModel {
  const runtime = useHostRuntimeStore();
  return mcpServerModelFor(serverId, runtime);
}

export function useMcpServer(model: McpServerModel): McpServerState {
  return useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
}
