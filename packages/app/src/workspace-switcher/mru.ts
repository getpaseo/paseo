import AsyncStorage from "@react-native-async-storage/async-storage";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import {
  createWorkspaceMruStore,
  WORKSPACE_MRU_STORAGE_KEY,
  type WorkspaceMruStorage,
} from "./internal/mru-store";
import type { SwitcherScreenLocation } from "./internal/location";

const workspaceMruStorage: WorkspaceMruStorage = {
  read: () => AsyncStorage.getItem(WORKSPACE_MRU_STORAGE_KEY),
  write: (value) => AsyncStorage.setItem(WORKSPACE_MRU_STORAGE_KEY, value),
  clear: () => AsyncStorage.removeItem(WORKSPACE_MRU_STORAGE_KEY),
};

export const workspaceMruStore = createWorkspaceMruStore(workspaceMruStorage);

export function recordWorkspaceVisit(selection: ActiveWorkspaceSelection): void {
  workspaceMruStore.recordVisit(selection);
}

export function recordPluginScreenVisit(location: SwitcherScreenLocation): void {
  workspaceMruStore.recordVisit(location);
}

export function hydrateWorkspaceMru(): Promise<void> {
  return workspaceMruStore.hydrate();
}

void hydrateWorkspaceMru();
