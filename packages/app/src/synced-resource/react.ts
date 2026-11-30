import type { SyncedResourceSnapshot } from "@getpaseo/client";
import type {
  SyncedResourceDefinition,
  SyncedResourceScope,
  SyncedResourceScopeShape,
  SyncedResourceValue,
} from "@getpaseo/protocol/synced-resource";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { z } from "zod";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { createHostSyncedResourceModel, type SyncedResourceFeature } from "./model";

interface ActivatableModel<Snapshot> {
  getSnapshot(): Snapshot;
  subscribe(listener: () => void): () => void;
  setActive(active: boolean): void;
}

/**
 * Mounts a model that follows the retained panel it renders in. `key` names what the model
 * observes: a new key builds a new model, and nothing else does.
 */
export function useActivatedModel<Model, Snapshot>(
  key: string,
  create: (initialActive: boolean) => Model & ActivatableModel<Snapshot>,
  enabled = true,
): { model: Model & ActivatableModel<Snapshot>; snapshot: Snapshot } {
  const panelActive = useRetainedPanelActive();
  const active = enabled && panelActive;
  // `create` and `active` are new on most renders. Only the key may replace the model.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const model = useMemo(() => create(active), [key]);
  useEffect(() => {
    model.setActive(active);
  }, [model, active]);
  const snapshot = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  return { model, snapshot };
}

/** Observes a synced resource while the caller is mounted in an active panel. */
export function useSyncedResource<
  TPrefix extends string,
  TScope extends SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny,
>(
  serverId: string,
  resource: SyncedResourceDefinition<TPrefix, TScope, TValue>,
  scope: SyncedResourceScope<TScope>,
  options?: { feature?: SyncedResourceFeature; enabled?: boolean },
): SyncedResourceSnapshot<SyncedResourceValue<TValue>> & { retry: () => void } {
  const feature = options?.feature;
  // Callers pass `scope` inline, so its key names the subscription, not its identity.
  const key = JSON.stringify([serverId, resource.prefix, resource.scopeKey(scope), feature]);
  const { model, snapshot } = useActivatedModel(
    key,
    (initialActive) =>
      createHostSyncedResourceModel({ serverId, resource, scope, feature, initialActive }),
    options?.enabled,
  );
  return { ...snapshot, retry: model.retry };
}
