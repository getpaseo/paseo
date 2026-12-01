import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { getFollowStatus, type FollowTarget, type FollowStatus } from "./model";

const errorKeys = {
  permission: "liveUpdates.permission",
  disconnected: "common.errors.daemonClientDisconnected",
  ended: "liveUpdates.ended",
  disabled: "liveUpdates.disabled",
} as const;

export class FollowError extends Error {
  constructor(readonly reason: keyof typeof errorKeys) {
    super(`Live Updates: ${reason}`);
    this.name = "FollowError";
  }
}

export function getFollowErrorKey(error: unknown) {
  return error instanceof FollowError ? errorKeys[error.reason] : "liveUpdates.failed";
}

export interface FollowSnapshot {
  target: FollowTarget | null;
  pending: boolean;
  error: string | null;
}

export interface FollowNotification {
  id: string;
  target: FollowTarget;
  agent: AgentSnapshotPayload;
  status: Exclude<FollowStatus, "ended">;
}

export interface FollowPorts {
  prepare: () => Promise<void>;
  fetchAgent: (target: FollowTarget) => Promise<AgentSnapshotPayload | null>;
  start: (notification: FollowNotification) => Promise<void>;
  update: (notification: FollowNotification) => Promise<void>;
  stop: (id: string) => Promise<void>;
  allowed: () => boolean;
  errorMessage: (error: unknown) => string;
}

/** One user-selected task, with obsolete requests fenced off before touching native state. */
export function createLiveUpdateFollow(ports: FollowPorts) {
  let snapshot: FollowSnapshot = { target: null, pending: false, error: null };
  let currentId: string | null = null;
  let sequence = 0;
  let fetchingId: string | null = null;
  let revision = 0;
  const listeners = new Set<() => void>();

  function publish(next: FollowSnapshot) {
    snapshot = next;
    listeners.forEach((listener) => listener());
  }

  async function stopNative(id: string): Promise<string | null> {
    try {
      await ports.stop(id);
      return null;
    } catch (error) {
      return ports.errorMessage(error);
    }
  }

  async function stop() {
    const id = currentId;
    if (!id) return;
    const stoppedSequence = sequence;
    currentId = null;
    publish({ target: null, pending: false, error: null });
    const error = await stopNative(id);
    if (error && currentId === null && sequence === stoppedSequence) {
      publish({ ...snapshot, error });
    }
  }

  async function start(target: FollowTarget) {
    const previousId = currentId;
    const id = String(++sequence);
    currentId = id;
    publish({ target, pending: true, error: null });
    try {
      if (previousId) await ports.stop(previousId);
      if (currentId !== id) return;
      if (!ports.allowed()) throw new FollowError("disabled");
      // Permission dialogs can stay open while the task finishes. Fetch only
      // after preparation, so starting never republishes a pre-dialog snapshot.
      await ports.prepare();
      if (currentId !== id) return;
      if (!ports.allowed()) throw new FollowError("disabled");
      const agent = await ports.fetchAgent(target);
      if (currentId !== id) return;
      if (!agent) throw new FollowError("ended");
      const status = getFollowStatus(agent);
      if (status === "ended") throw new FollowError("ended");
      if (!ports.allowed()) throw new FollowError("disabled");
      await ports.start({ id, target, agent, status });
      if (currentId !== id) {
        await stopNative(id);
        return;
      }
      publish({ target, pending: false, error: null });
    } catch (error) {
      if (currentId !== id) return;
      currentId = null;
      publish({ target: null, pending: false, error: ports.errorMessage(error) });
      await stopNative(id);
    }
  }

  async function tick(id: string) {
    const target = snapshot.target;
    if (currentId !== id || snapshot.pending || !target || fetchingId === id) return;
    if (!ports.allowed()) {
      await stop();
      return;
    }
    fetchingId = id;
    const fetchedRevision = revision;
    try {
      const agent = await ports.fetchAgent(target);
      if (currentId !== id || revision !== fetchedRevision) return;
      await accept(id, agent);
    } catch (error) {
      // Native freshness deadlines remain authoritative if JS or the network stalls.
      if (currentId === id) publish({ ...snapshot, error: ports.errorMessage(error) });
    } finally {
      if (fetchingId === id) fetchingId = null;
    }
  }

  async function accept(id: string, agent: AgentSnapshotPayload | null) {
    const target = snapshot.target;
    if (currentId !== id || snapshot.pending || !target) return;
    revision += 1;
    const acceptedRevision = revision;
    const status = agent ? getFollowStatus(agent) : "ended";
    if (!agent || status === "ended" || !ports.allowed()) {
      await stop();
      return;
    }
    try {
      await ports.update({ id, target, agent, status });
      if (currentId === id && revision === acceptedRevision && snapshot.error) {
        publish({ ...snapshot, error: null });
      }
    } catch (error) {
      if (currentId === id && revision === acceptedRevision) {
        publish({ ...snapshot, error: ports.errorMessage(error) });
      }
    }
  }

  function stopped(id: string, error: string | null) {
    if (currentId !== id) return;
    currentId = null;
    publish({ target: null, pending: false, error });
  }

  return {
    start,
    stop,
    tick,
    accept,
    getId: () => currentId,
    stopped,
    waitForStop(id: string): Promise<void> {
      if (currentId !== id) return Promise.resolve();
      return new Promise((resolve) => {
        const listener = () => {
          if (currentId === id) return;
          listeners.delete(listener);
          resolve();
        };
        listeners.add(listener);
      });
    },
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
