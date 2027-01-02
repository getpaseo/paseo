import type { AcpSessionObserverEvent } from "../acp.js";
import type { ProviderEvent } from "../provider.js";

export type SessionTreeEvent =
  | AcpSessionObserverEvent
  | Extract<ProviderEvent, { type: "session.updated" }>;

interface ObservedSession {
  parentSessionId: string | null;
  canHaveSubsessions: boolean;
}

/**
 * The child sessions an ACP runtime or observer has published, as the host sees them. The host
 * rejects a `session.opened` whose parent is not open and advertising `session.subsession`, and
 * that rejection fails the whole provider connection. `admit` returns what is safe to forward and
 * reports what it drops, so malformed child frames cannot take every other session down with them.
 */
export class ObserverSessionTree {
  private readonly sessions = new Map<string, ObservedSession>();

  /** The root session negotiated `session.subsession`, or its subsessions would not exist. */
  constructor(
    rootSessionId: string,
    private readonly onDrop: (reason: string) => void,
  ) {
    this.sessions.set(rootSessionId, { parentSessionId: null, canHaveSubsessions: true });
  }

  admit<Event extends SessionTreeEvent>(event: Event): Event[] {
    if (event.type === "session.opened") return this.admitOpened(event) as Event[];
    if (event.type === "session.closed") return this.admitClosed(event) as Event[];
    if (!this.sessions.has(event.sessionId)) {
      this.onDrop(`${event.type} for session ${event.sessionId}, which is not open`);
      return [];
    }
    return [event];
  }

  /** Closes every open descendant of `sessionId` (deepest first), leaving `sessionId` open. */
  closeDescendants(sessionId: string): Array<Extract<ProviderEvent, { type: "session.closed" }>> {
    const descendants = this.descendantsOf(sessionId).toReversed();
    for (const descendantId of descendants) this.sessions.delete(descendantId);
    return descendants.map((descendantId) => ({ type: "session.closed", sessionId: descendantId }));
  }

  private admitOpened(
    event: Extract<SessionTreeEvent, { type: "session.opened" }>,
  ): SessionTreeEvent[] {
    if (this.sessions.has(event.sessionId)) {
      this.onDrop(`session.opened for ${event.sessionId}, which is already open`);
      return [];
    }
    const parent = this.sessions.get(event.parentSessionId);
    if (!parent) {
      this.onDrop(
        `session.opened for ${event.sessionId} beneath ${event.parentSessionId}, which is not open`,
      );
      return [];
    }
    if (!parent.canHaveSubsessions) {
      this.onDrop(
        `session.opened for ${event.sessionId} beneath ${event.parentSessionId}, which did not advertise session.subsession`,
      );
      return [];
    }
    this.sessions.set(event.sessionId, {
      parentSessionId: event.parentSessionId,
      canHaveSubsessions: event.capabilities.includes("session.subsession"),
    });
    return [event];
  }

  /** Closing a session closes its open descendants first, so none is left under a closed parent. */
  private admitClosed(
    event: Extract<SessionTreeEvent, { type: "session.closed" }>,
  ): SessionTreeEvent[] {
    if (!this.sessions.has(event.sessionId)) {
      this.onDrop(`session.closed for session ${event.sessionId}, which is not open`);
      return [];
    }
    // Pre-order reversed puts every descendant before its own parent.
    const descendants = this.descendantsOf(event.sessionId).toReversed();
    for (const sessionId of [...descendants, event.sessionId]) this.sessions.delete(sessionId);
    return [
      ...descendants.map((sessionId): SessionTreeEvent => ({ type: "session.closed", sessionId })),
      event,
    ];
  }

  private descendantsOf(sessionId: string): string[] {
    const descendants: string[] = [];
    for (const [candidate, session] of this.sessions) {
      if (session.parentSessionId !== sessionId) continue;
      descendants.push(candidate, ...this.descendantsOf(candidate));
    }
    return descendants;
  }
}
