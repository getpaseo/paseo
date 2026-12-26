export interface TerminalRendererReadyChange {
  streamKey: string;
  isReady: boolean;
}

export function applyTerminalRendererReadyChange(
  currentReadyStreamKey: string | null,
  change: TerminalRendererReadyChange,
): string | null {
  if (change.isReady) {
    return change.streamKey;
  }

  return currentReadyStreamKey === change.streamKey ? null : currentReadyStreamKey;
}

export function resolveTerminalStreamTarget(input: {
  terminalId: string;
  terminalStreamKey: string;
  rendererReadyStreamKey: string | null;
  isWorkspaceFocused: boolean;
  isCreationPending?: boolean;
}): string | null {
  return input.isWorkspaceFocused &&
    !input.isCreationPending &&
    input.rendererReadyStreamKey === input.terminalStreamKey
    ? input.terminalId
    : null;
}

export function shouldShowTerminalLoadingOverlay(input: {
  isWorkspaceFocused: boolean;
  isReconnecting: boolean;
  hasStreamError: boolean;
  isAttaching: boolean;
  isCreationFailed?: boolean;
  rendererReadyStreamKey: string | null;
  terminalStreamKey: string;
}): boolean {
  return (
    input.isWorkspaceFocused &&
    !input.isReconnecting &&
    !input.hasStreamError &&
    !input.isCreationFailed &&
    (input.isAttaching || input.rendererReadyStreamKey !== input.terminalStreamKey)
  );
}
