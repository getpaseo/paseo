import AsyncStorage from "@react-native-async-storage/async-storage";
import type { StateStorage } from "zustand/middleware";
import { z } from "zod";
import { WorkspaceDraftTabSetupStorageSchema } from "./workspace-layout-storage";
import {
  useWorkspaceDraftSubmissionStore,
  type PendingWorkspaceDraftSetup,
} from "./workspace-draft-submission-store";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { createDraftPersistStorage } from "./draft-store/persistence";

type Store = typeof useWorkspaceDraftSubmissionStore;
const KEY = "workspace-draft-setups";
const Schema: z.ZodType<{ setupByDraftId: Record<string, PendingWorkspaceDraftSetup> }> = z.object({
  setupByDraftId: z.record(
    z.string(),
    z.object({
      setup: WorkspaceDraftTabSetupStorageSchema,
      sourceDirectory: z.string().nullable().optional(),
    }),
  ),
});

/** Pending promises remain volatile; only the setup needed to rebuild a source draft is saved. */
export function createWorkspaceDraftSetupPersistence(
  storage: StateStorage = AsyncStorage,
  store: Store = useWorkspaceDraftSubmissionStore,
) {
  const persistence = createDraftPersistStorage(createValidatedPersistStorage(storage, Schema));
  let ready = false;
  let hydrating: Promise<void> | undefined;
  const touched = new Set<string>();
  const unsubscribe = store.subscribe((state, previous) => {
    if (state.setupByDraftId === previous.setupByDraftId) return;
    for (const key of new Set([
      ...Object.keys(state.setupByDraftId),
      ...Object.keys(previous.setupByDraftId),
    ])) {
      if (state.setupByDraftId[key] !== previous.setupByDraftId[key]) touched.add(key);
    }
    if (ready)
      void persistence.setItem(KEY, {
        state: { setupByDraftId: state.setupByDraftId },
        version: 1,
      });
  });
  const hydrate = async () => {
    if (ready) return;
    hydrating ??= (async () => {
      const saved = await persistence.getItem(KEY);
      const restored = { ...saved?.state.setupByDraftId };
      for (const key of touched) delete restored[key];
      store.setState({ setupByDraftId: { ...restored, ...store.getState().setupByDraftId } });
      ready = true;
    })().finally(() => {
      hydrating = undefined;
    });
    await hydrating;
  };
  return {
    hydrate,
    hasHydrated: () => ready,
    checkpoint: async () => {
      await hydrate();
      await persistence.checkpoint(KEY, {
        state: { setupByDraftId: store.getState().setupByDraftId },
        version: 1,
      });
    },
    dispose: unsubscribe,
  };
}
export const workspaceDraftSetups = createWorkspaceDraftSetupPersistence();
