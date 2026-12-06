export interface FocusModalityKeyEvent {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}

export function isTabNavigationKey(event: FocusModalityKeyEvent): boolean {
  return (
    event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing
  );
}

export function installWebFocusModality(): () => void {
  return () => {};
}

export function isWebFocusModalityInstalled(): boolean {
  return false;
}

export function isWebKeyboardFocusNavActive(): boolean {
  return false;
}

export function suppressWebFocusRing(): void {}

export function markWebKeyboardFocusNav(): void {}
