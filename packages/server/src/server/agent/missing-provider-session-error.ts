/**
 * Thrown when a provider has no session under a persisted handle, for example because its process
 * ended before it saved the session's first turn. Reopening the handle can never succeed, so the
 * agent manager forgets it and the agent's next prompt starts a new provider session.
 */
export class MissingProviderSessionError extends Error {
  constructor(sessionId: string, detail: string, options?: { cause?: unknown }) {
    super(
      `Session ${sessionId} could not be reopened: the provider has no saved copy (${detail}). Your next message starts a new session, which will not see this chat's earlier messages.`,
      options,
    );
    this.name = "MissingProviderSessionError";
  }
}

export function isMissingProviderSessionError(
  error: unknown,
): error is MissingProviderSessionError {
  return error instanceof MissingProviderSessionError;
}
