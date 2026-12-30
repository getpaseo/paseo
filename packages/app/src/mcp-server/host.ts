import { useMemo, useSyncExternalStore } from "react";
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

function createRuntimeMcpServerModel(serverId: string, runtime: HostRuntimeStore): McpServerModel {
  return createMcpServerModel({
    hasHost: () => runtime.getSnapshot(serverId) != null,
    // The daemon client implements more than this; the model needs only MCP Server calls.
    getClient: (): McpServerClient | null => {
      const snapshot = runtime.getSnapshot(serverId);
      return snapshot && isHostRuntimeConnected(snapshot) ? snapshot.client : null;
    },
    getConnectionEpoch: () => runtime.getSnapshot(serverId)?.connectionEpoch ?? 0,
    subscribe: (listener) => runtime.subscribe(serverId, listener),
  });
}

/**
 * The one MCP Server model for a host within a runtime store. It observes the host only while
 * subscribed and is evicted when the host is removed from the runtime. Absent hosts are never
 * cached or watched globally, so stale server IDs leave no listeners behind.
 */
export function mcpServerModelFor(
  serverId: string,
  runtime: HostRuntimeStore = getHostRuntimeStore(),
): McpServerModel {
  const models = runtimeModels(runtime);
  const existing = models.get(serverId);
  if (existing) return existing;
  const model = createRuntimeMcpServerModel(serverId, runtime);
  if (runtime.getSnapshot(serverId) == null) {
    return model;
  }
  models.set(serverId, model);
  const stopWatchingHost = runtime.subscribe(serverId, () => {
    if (runtime.getSnapshot(serverId) == null && models.get(serverId) === model) {
      models.delete(serverId);
      stopWatchingHost();
    }
  });
  return model;
}

export function useMcpServerModel(serverId: string): McpServerModel {
  const runtime = useHostRuntimeStore();
  const hasHost = useSyncExternalStore(
    (listener) => runtime.subscribe(serverId, listener),
    () => runtime.getSnapshot(serverId) != null,
    () => runtime.getSnapshot(serverId) != null,
  );
  return useMemo(
    () =>
      hasHost
        ? mcpServerModelFor(serverId, runtime)
        : createRuntimeMcpServerModel(serverId, runtime),
    [hasHost, runtime, serverId],
  );
}

export function useMcpServer(model: McpServerModel): McpServerState {
  return useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
}
