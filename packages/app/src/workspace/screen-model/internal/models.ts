import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceHostPort } from "./commands";
import { createWorkspaceScreenModel, type WorkspaceScreenModel } from "./model";

export interface WorkspaceScreenModels {
  get(workspace: WorkspaceRef): WorkspaceScreenModel;
  retain(keys: ReadonlySet<string>): void;
  disposeAll(): void;
}

/**
 * Owns one `WorkspaceScreenModel` per retained workspace in the deck.
 * Models are created lazily on first access and disposed when evicted from retention.
 */
export function createWorkspaceScreenModels(
  createHost: (workspace: WorkspaceRef) => WorkspaceHostPort,
): WorkspaceScreenModels {
  const modelsByKey = new Map<string, WorkspaceScreenModel>();

  function get(workspace: WorkspaceRef): WorkspaceScreenModel {
    const existing = modelsByKey.get(workspace.key);
    if (existing) {
      return existing;
    }
    const created = createWorkspaceScreenModel(workspace, createHost(workspace));
    modelsByKey.set(workspace.key, created);
    return created;
  }

  function retain(keys: ReadonlySet<string>): void {
    for (const [key, model] of modelsByKey) {
      if (keys.has(key)) {
        continue;
      }
      modelsByKey.delete(key);
      model.dispose();
    }
  }

  function disposeAll(): void {
    const entries = Array.from(modelsByKey.values());
    modelsByKey.clear();
    for (const model of entries) {
      model.dispose();
    }
  }

  return {
    get,
    retain,
    disposeAll,
  };
}
