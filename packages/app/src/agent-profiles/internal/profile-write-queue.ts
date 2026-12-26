import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { AgentProfileValue } from "./profile-form-model";

export type AgentProfileWriteFailure = "host_unavailable" | "profile_missing";

/** Why the list was not written. */
export class AgentProfileWriteError extends Error {
  constructor(readonly reason: AgentProfileWriteFailure) {
    super(`Agent profile write failed: ${reason}`);
    this.name = "AgentProfileWriteError";
  }
}

/**
 * Returns the list the host should have. Returning `current` itself means there is nothing to
 * write; an edit that can no longer apply throws.
 */
export type AgentProfileListUpdater = (current: readonly AgentProfile[]) => readonly AgentProfile[];

export interface AgentProfileWriteStep {
  readCurrent: () => readonly AgentProfile[] | null;
  write: (next: AgentProfile[]) => Promise<AgentProfile[]>;
  updater: AgentProfileListUpdater;
}

export interface AgentProfileWriteQueue {
  /** Resolves with the host's list once it holds the edit, or rejects. */
  enqueue(serverId: string | null, step: AgentProfileWriteStep): Promise<AgentProfile[]>;
}

function indexOfProfile(current: readonly AgentProfile[], profileId: string): number {
  const index = current.findIndex((entry) => entry.id === profileId);
  if (index < 0) {
    throw new AgentProfileWriteError("profile_missing");
  }
  return index;
}

/** Replaces a profile rather than merging into it: `value` omits the fields the user cleared. */
export function replaceAgentProfile(
  current: readonly AgentProfile[],
  profileId: string,
  value: AgentProfileValue,
): AgentProfile[] {
  const next = [...current];
  next[indexOfProfile(current, profileId)] = { ...value, id: profileId };
  return next;
}

/** Puts a copy of a profile right below it. */
export function duplicateAgentProfile(
  current: readonly AgentProfile[],
  profileId: string,
  copy: (source: AgentProfile) => AgentProfile,
): AgentProfile[] {
  const index = indexOfProfile(current, profileId);
  const next = [...current];
  next.splice(index + 1, 0, copy(current[index]));
  return next;
}

/** A profile that is already gone is removed: there is nothing to write. */
export function removeAgentProfileById(
  current: readonly AgentProfile[],
  profileId: string,
): readonly AgentProfile[] {
  const next = current.filter((entry) => entry.id !== profileId);
  return next.length === current.length ? current : next;
}

/** Puts the profiles in the order of `orderedIds`. Ones it does not name follow, as they were. */
export function orderAgentProfiles(
  current: readonly AgentProfile[],
  orderedIds: readonly string[],
): AgentProfile[] {
  const byId = new Map(current.map((entry) => [entry.id, entry]));
  const next: AgentProfile[] = [];
  for (const id of orderedIds) {
    const entry = byId.get(id);
    if (entry) {
      next.push(entry);
      byId.delete(id);
    }
  }
  return [...next, ...byId.values()];
}

export type AgentProfileMove = "up" | "down" | "top";

/** Moves one profile. One that cannot move stays, and there is nothing to write. */
export function moveAgentProfile(
  current: readonly AgentProfile[],
  profileId: string,
  move: AgentProfileMove,
): readonly AgentProfile[] {
  const index = current.findIndex((entry) => entry.id === profileId);
  const target = { up: index - 1, down: index + 1, top: 0 }[move];
  if (index < 0 || target === index || target < 0 || target >= current.length) {
    return current;
  }
  const next = [...current];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item);
  return next;
}

async function runQueuedWrite(
  previous: Promise<void>,
  step: AgentProfileWriteStep,
): Promise<AgentProfile[]> {
  await previous;
  const current = step.readCurrent();
  if (current === null) {
    throw new AgentProfileWriteError("host_unavailable");
  }
  const next = step.updater(current);
  if (next === current) {
    return [...current];
  }
  return step.write([...next]);
}

/**
 * Serializes profile list writes per host so overlapping mutations (rapid composer
 * `+` saves, Undo while another save is in flight, split-pane composers) each compute
 * their update against the result of the previous write instead of overwriting it.
 */
export function createAgentProfileWriteQueue(): AgentProfileWriteQueue {
  const tails = new Map<string, Promise<void>>();

  return {
    async enqueue(serverId, step) {
      if (!serverId) {
        throw new AgentProfileWriteError("host_unavailable");
      }
      const previous = tails.get(serverId) ?? Promise.resolve();
      const result = runQueuedWrite(previous, step);
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(serverId, tail);
      void tail.finally(() => {
        if (tails.get(serverId) === tail) {
          tails.delete(serverId);
        }
      });
      return result;
    },
  };
}
