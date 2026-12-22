export class DaemonConnectionError extends Error {
  readonly serverId?: string;
  readonly outcome?: "unknown";
  constructor(
    message: string,
    readonly code:
      | "DAEMON_CONNECTION_LOST"
      | "DAEMON_REQUEST_TIMEOUT"
      | "DAEMON_IDENTITY_MISMATCH" = "DAEMON_CONNECTION_LOST",
    context?: { serverId?: string; outcome?: "unknown"; cause?: Error },
  ) {
    super(message, context?.cause ? { cause: context.cause } : undefined);
    this.serverId = context?.serverId;
    this.outcome = context?.outcome;
    this.name = "DaemonConnectionError";
  }
}
