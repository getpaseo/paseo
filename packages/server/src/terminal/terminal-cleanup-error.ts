export interface UnconfirmedTerminalProcess {
  pid: number;
  role: string;
  reason: string;
  detail: string;
}

export interface UnreadableTerminalWorkerRecord {
  path: string;
  error: string;
}

export class TerminalCleanupNotConfirmedError extends Error {
  readonly code = "TERMINAL_CLEANUP_NOT_CONFIRMED";
  readonly unresolved: UnconfirmedTerminalProcess[];
  readonly unreadableRecords: UnreadableTerminalWorkerRecord[];

  constructor(
    unresolved: UnconfirmedTerminalProcess[],
    unreadableRecords: UnreadableTerminalWorkerRecord[] = [],
  ) {
    super(
      [
        "Terminal cleanup was not confirmed.",
        ...(unresolved.length > 0
          ? [
              "These processes may still be running:",
              ...unresolved.map(
                (entry) => `  pid ${entry.pid} (${entry.role}): ${entry.reason} (${entry.detail})`,
              ),
              "Their record is kept; the next `paseo daemon stop` retries the cleanup.",
            ]
          : []),
        ...(unreadableRecords.length > 0
          ? [
              "These records cannot be read, so the processes they name cannot be checked:",
              ...unreadableRecords.map((entry) => `  ${entry.path}: ${entry.error}`),
              "Repair or remove each once you have checked its processes are gone.",
            ]
          : []),
      ].join("\n"),
    );
    this.name = "TerminalCleanupNotConfirmedError";
    this.unresolved = unresolved;
    this.unreadableRecords = unreadableRecords;
  }
}
