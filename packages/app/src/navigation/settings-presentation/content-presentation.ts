import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { SettingsSidebarCloseDecision, SettingsSidebarVisit } from "./model";

export interface SettingsTransitionEvent {
  data: { closing: boolean };
}

export interface SettingsBeforeRemoveEvent {
  data: { action: { type: string } };
  preventDefault: () => void;
}

export interface SettingsTransitionNavigation {
  addListener: (
    event: "transitionStart" | "transitionEnd",
    listener: (event: SettingsTransitionEvent) => void,
  ) => () => void;
}

export interface SettingsBeforeRemoveNavigation {
  addListener: (
    event: "beforeRemove",
    listener: (event: SettingsBeforeRemoveEvent) => void,
  ) => () => void;
}

export interface SettingsSwipeOptionsNavigation {
  setOptions: (options: { gestureEnabled: boolean | undefined }) => void;
}

export function shouldDisableSettingsNativeBackSwipe(input: {
  isWebPlatform: boolean;
  isRoot: boolean;
  isCompact: boolean;
  sidebarReturn: SettingsSidebarVisit | null;
}): boolean {
  return (
    !input.isWebPlatform &&
    input.isRoot &&
    input.isCompact &&
    input.sidebarReturn !== null &&
    input.sidebarReturn.phase !== "completing"
  );
}

export function syncSettingsNativeBackSwipeGesture(input: {
  isWebPlatform: boolean;
  isRoot: boolean;
  disableNativeBackSwipe: boolean;
  navigation: SettingsSwipeOptionsNavigation;
}): void {
  if (input.isWebPlatform || !input.isRoot) return;
  input.navigation.setOptions({
    gestureEnabled: input.disableNativeBackSwipe ? false : undefined,
  });
}

export function attachSettingsNativeTransitions(input: {
  isWebPlatform: boolean;
  navigation: SettingsTransitionNavigation;
  onPresent: () => void;
}): () => void {
  if (input.isWebPlatform) return () => {};
  const handleTransition = ({ data }: SettingsTransitionEvent) => {
    if (!data.closing) input.onPresent();
  };
  const unsubscribeStart = input.navigation.addListener("transitionStart", handleTransition);
  const unsubscribeEnd = input.navigation.addListener("transitionEnd", handleTransition);
  return () => {
    unsubscribeStart();
    unsubscribeEnd();
  };
}

export function attachSettingsRootBackGuard(input: {
  isWebPlatform: boolean;
  isRoot: boolean;
  isCompact: boolean;
  navigation: SettingsBeforeRemoveNavigation;
  onRequestClose: () => SettingsSidebarCloseDecision;
  onNavigateToWorkspace: (destination: ActiveWorkspaceSelection) => void;
}): () => void {
  if (input.isWebPlatform || !input.isRoot || !input.isCompact) return () => {};
  return input.navigation.addListener("beforeRemove", (event) => {
    const actionType = event.data.action.type;
    if (actionType !== "GO_BACK" && actionType !== "POP") {
      return;
    }
    const close = input.onRequestClose();
    if (close.kind === "none") return;
    event.preventDefault();
    if (close.kind === "complete") {
      input.onNavigateToWorkspace(close.destination);
    }
  });
}

export function presentSettingsWebContent(input: {
  isWebPlatform: boolean;
  focused: boolean;
  onPresent: () => void;
}): void {
  if (input.isWebPlatform && input.focused) input.onPresent();
}
