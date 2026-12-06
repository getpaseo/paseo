import {
  WorkspacePlacementSchema,
  type WorkspacePlacement,
} from "@/screens/new-workspace/setup-storage";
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
import { withCreationAdmissionLock } from "@/composer/draft/creation-admission-lock";
import { withLocalCreationAdmissionLock } from "@/composer/draft/creation-admission-lock.local";

function mergeScopeUpdates<T>(
  previous: Record<string, T>,
  next: Record<string, T>,
  saved: Record<string, T>,
  admittedKey?: string,
) {
  const merged = { ...saved };
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  if (admittedKey) keys.add(admittedKey);
  for (const key of keys) {
    if (key !== admittedKey && JSON.stringify(previous[key]) === JSON.stringify(next[key]))
      continue;
    if (next[key] !== undefined) merged[key] = next[key];
    else delete merged[key];
  }
  return merged;
}

type Store = typeof useWorkspaceDraftSubmissionStore;
const KEY = "workspace-draft-setups";
const Schema: z.ZodType<{
  setupByDraftId: Record<string, PendingWorkspaceDraftSetup>;
  placementByScope: Record<string, WorkspacePlacement>;
}> = z.object({
  placementByScope: z.record(z.string(), WorkspacePlacementSchema).default({}),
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
  withLock = withLocalCreationAdmissionLock,
) {
  const validated = createValidatedPersistStorage(storage, Schema);
  let lastWritten: z.infer<typeof Schema> = { setupByDraftId: {}, placementByScope: {} };
  const admittedSetups = new WeakMap<z.infer<typeof Schema>, string>();
  const persistence = createDraftPersistStorage({
    getItem: (name) =>
      withLock(KEY, async () => {
        const saved = await validated.getItem(name);
        lastWritten = saved?.state ?? { setupByDraftId: {}, placementByScope: {} };
        return saved;
      }),
    setItem: (name, value) =>
      withLock(KEY, async () => {
        const saved = await validated.getItem(name);
        await validated.setItem(name, {
          ...value,
          state: {
            setupByDraftId: mergeScopeUpdates(
              lastWritten.setupByDraftId,
              value.state.setupByDraftId,
              saved?.state.setupByDraftId ?? {},
              admittedSetups.get(value.state),
            ),
            placementByScope: mergeScopeUpdates(
              lastWritten.placementByScope,
              value.state.placementByScope,
              saved?.state.placementByScope ?? {},
            ),
          },
        });
        lastWritten = value.state;
      }),
    removeItem: (name) =>
      withLock(KEY, async () => {
        await validated.removeItem(name);
        lastWritten = { setupByDraftId: {}, placementByScope: {} };
      }),
  });
  let ready = false;
  let hydrating: Promise<void> | undefined;
  const touched = new Set<string>();
  const touchedPlacements = new Set<string>();
  const stateForStorage = () => ({
    setupByDraftId: store.getState().setupByDraftId,
    placementByScope: store.getState().placementByScope,
  });
  const unsubscribe = store.subscribe((state, previous) => {
    if (
      state.setupByDraftId === previous.setupByDraftId &&
      state.placementByScope === previous.placementByScope
    )
      return;
    for (const key of new Set([
      ...Object.keys(state.placementByScope),
      ...Object.keys(previous.placementByScope),
    ])) {
      if (state.placementByScope[key] !== previous.placementByScope[key])
        touchedPlacements.add(key);
    }
    for (const key of new Set([
      ...Object.keys(state.setupByDraftId),
      ...Object.keys(previous.setupByDraftId),
    ])) {
      if (state.setupByDraftId[key] !== previous.setupByDraftId[key]) touched.add(key);
    }
    if (ready)
      void persistence.setItem(KEY, {
        state: stateForStorage(),
        version: 1,
      });
  });
  const hydrate = async () => {
    if (ready) return;
    hydrating ??= (async () => {
      const saved = await persistence.getItem(KEY);
      const restored = { ...saved?.state.setupByDraftId };
      for (const key of touched) delete restored[key];
      const placements = { ...saved?.state.placementByScope };
      for (const key of touchedPlacements) delete placements[key];
      store.setState({
        setupByDraftId: { ...restored, ...store.getState().setupByDraftId },
        placementByScope: { ...placements, ...store.getState().placementByScope },
      });
      ready = true;
    })().finally(() => {
      hydrating = undefined;
    });
    await hydrating;
  };
  return {
    hydrate,
    hasHydrated: () => ready,
    checkpoint: async (input?: { draftId?: string }) => {
      await hydrate();
      const snapshot = stateForStorage();
      // A new admission owns its setup even if a peer consumed the old copy.
      if (input?.draftId) admittedSetups.set(snapshot, input.draftId);
      await persistence.checkpoint(KEY, {
        state: snapshot,
        version: 1,
      });
    },
    dispose: unsubscribe,
  };
}
export const workspaceDraftSetups = createWorkspaceDraftSetupPersistence(
  AsyncStorage,
  useWorkspaceDraftSubmissionStore,
  withCreationAdmissionLock,
);
