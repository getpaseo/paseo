import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";

export type RelayErrorKey =
  | "devices.relay.turnOnError"
  | "devices.relay.turnOffError"
  | "devices.relay.statusError";

export interface RelayControlStateInput {
  status: DaemonRelayStatus | undefined;
  statusUpdatedAt: number;
  statusError: boolean;
  changePending: boolean;
  /** Where the latest change was going; undefined before the first one. */
  changeEnabled?: boolean;
  changeError: Error | null;
  refreshPending: boolean;
  refreshError: boolean;
  refreshSubmittedAt: number;
}

export type RelayControlError =
  /** The app could not read or change the setting. */
  | { kind: "request"; key: RelayErrorKey; reason?: string }
  /** The host could not reach the relay, in its own words. */
  | { kind: "relay"; reason: string };

export interface RelayControlState {
  /** What the row describes: the host's status, or where a change in flight is taking it. */
  shown: DaemonRelayStatus | undefined;
  /** Null while there is no status. */
  value: boolean | null;
  showSwitch: boolean;
  switchDisabled: boolean;
  showRefresh: boolean;
  refreshing: boolean;
  refreshDisabled: boolean;
  error: RelayControlError | null;
}

function resolveShownStatus(input: RelayControlStateInput): DaemonRelayStatus | undefined {
  const { status, changePending, changeEnabled } = input;
  if (!status || !changePending || changeEnabled === undefined) return status;
  return {
    ...status,
    enabled: changeEnabled,
    state: changeEnabled ? "connecting" : "off",
    lastError: null,
  };
}

function resolveError(
  input: RelayControlStateInput,
  shown: DaemonRelayStatus | undefined,
): RelayControlError | null {
  if (input.changeError) {
    return {
      kind: "request",
      key: input.changeEnabled ? "devices.relay.turnOnError" : "devices.relay.turnOffError",
      reason: input.changeError.message,
    };
  }
  const refreshFailed = input.refreshError && input.refreshSubmittedAt >= input.statusUpdatedAt;
  const neverLoaded = !input.refreshPending && input.statusError && !input.status;
  if (refreshFailed || neverLoaded) {
    return { kind: "request", key: "devices.relay.statusError" };
  }
  if (shown?.enabled && shown.lastError) return { kind: "relay", reason: shown.lastError };
  return null;
}

/** Derives the Relay row's controls from the host's status and the latest change or refresh. */
export function resolveRelayControlState(input: RelayControlStateInput): RelayControlState {
  const shown = resolveShownStatus(input);
  const busy = input.changePending || input.refreshPending;
  const showRefresh = shown
    ? shown.state === "error"
    : input.statusError || input.refreshError || input.refreshPending;
  return {
    shown,
    value: shown?.enabled ?? null,
    showSwitch: shown !== undefined || !showRefresh,
    switchDisabled: !shown || shown.lockedBy === "launch" || busy,
    showRefresh,
    refreshing: input.refreshPending,
    refreshDisabled: busy,
    error: resolveError(input, shown),
  };
}
