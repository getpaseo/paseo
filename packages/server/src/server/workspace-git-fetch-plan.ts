import type { GitConfigSections } from "./git-config-sections.js";
import { isGitFetchAuthError, type GitRemoteFetchFailure } from "./workspace-git-fetch.js";

/** What background fetch keeps fresh for one repository. */
export interface RemoteFetchPlan {
  remotes: readonly string[];
  /**
   * A changed origin URL, or an edit to a planned remote's configuration, is a reason to retry,
   * like a changed set of remotes.
   */
  originUrl: string | null;
  remoteConfig: string;
}

/**
 * Plans a repository's fetch from its observed checkouts: every remote one of them depends on,
 * else `origin` if it is configured. Returns null when there is nothing to fetch.
 */
export function planRemoteFetch(
  checkouts: readonly { fetchRemotes: readonly string[]; remoteUrl: string | null }[],
  config: GitConfigSections | null,
): RemoteFetchPlan | null {
  const originUrl = checkouts.find((checkout) => checkout.remoteUrl !== null)?.remoteUrl ?? null;
  let remotes = [...new Set(checkouts.flatMap((checkout) => checkout.fetchRemotes))].sort();
  if (remotes.length === 0 && originUrl !== null) {
    remotes = ["origin"];
  }
  if (remotes.length === 0) {
    return null;
  }
  const remoteBlocks = config?.nonBranchBlocks.filter(
    (block) =>
      block.section === "remote" && block.subsection !== null && remotes.includes(block.subsection),
  );
  return { remotes, originUrl, remoteConfig: JSON.stringify(remoteBlocks ?? []) };
}

export function isSameRemoteFetchPlan(a: RemoteFetchPlan | null, b: RemoteFetchPlan): boolean {
  return (
    a !== null &&
    a.originUrl === b.originUrl &&
    a.remoteConfig === b.remoteConfig &&
    a.remotes.length === b.remotes.length &&
    a.remotes.every((remote, index) => remote === b.remotes[index])
  );
}

type RemoteTrouble =
  | { kind: "paused-auth"; error: unknown }
  | { kind: "backoff"; error: unknown; consecutiveErrors: number; waitMs: number };

/** Whether fetching works, and the error to show when it does not. */
export type RemoteFetchHealth =
  | { status: "idle"; error: null }
  | { status: "paused-auth" | "error"; error: unknown };

export type RemoteFetchSetback =
  | { kind: "paused-auth"; remote: string; error: unknown }
  | { kind: "backoff"; remote: string; error: unknown; attempt: number; retryInMs: number };

export interface RemoteFetchScheduleOptions {
  intervalMs: number;
  retryDelayMs: (consecutiveErrors: number) => number;
}

/**
 * Keeps each remote's failures apart, so one that is down or needs credentials never slows or
 * stops the others. An authentication failure pauses a remote until `reset`; any other failure
 * makes it wait longer each time.
 */
export class RemoteFetchSchedule {
  private readonly troubled = new Map<string, RemoteTrouble>();

  constructor(private readonly options: RemoteFetchScheduleOptions) {}

  get hasTrouble(): boolean {
    return this.troubled.size > 0;
  }

  /** The remotes to fetch now. */
  due(remotes: readonly string[]): string[] {
    return remotes.filter((remote) => {
      const trouble = this.troubled.get(remote);
      return !trouble || (trouble.kind === "backoff" && trouble.waitMs <= 0);
    });
  }

  record(
    attempted: readonly string[],
    failures: readonly GitRemoteFetchFailure[],
  ): RemoteFetchSetback[] {
    const setbacks: RemoteFetchSetback[] = [];
    for (const remote of attempted) {
      const failure = failures.find((entry) => entry.remote === remote);
      if (!failure) {
        this.troubled.delete(remote);
        continue;
      }
      const { error } = failure;
      if (isGitFetchAuthError(error)) {
        this.troubled.set(remote, { kind: "paused-auth", error });
        setbacks.push({ kind: "paused-auth", remote, error });
        continue;
      }
      const previous = this.troubled.get(remote);
      const attempt = previous?.kind === "backoff" ? previous.consecutiveErrors + 1 : 1;
      const retryInMs = this.options.retryDelayMs(attempt);
      this.troubled.set(remote, {
        kind: "backoff",
        error,
        consecutiveErrors: attempt,
        waitMs: retryInMs,
      });
      setbacks.push({ kind: "backoff", remote, error, attempt, retryInMs });
    }
    return setbacks;
  }

  /** A remote waiting for credentials comes first, since only a person can fix it. */
  health(remotes: readonly string[]): RemoteFetchHealth {
    const troubles = remotes.flatMap((remote) => this.troubled.get(remote) ?? []);
    const paused = troubles.find((trouble) => trouble.kind === "paused-auth");
    if (paused) {
      return { status: "paused-auth", error: paused.error };
    }
    if (troubles.length > 0) {
      return { status: "error", error: troubles[0].error };
    }
    return { status: "idle", error: null };
  }

  /** How long until a remote is due again, or null when every remote is paused. */
  nextDelayMs(remotes: readonly string[]): number | null {
    let next: number | null = null;
    for (const remote of remotes) {
      const trouble = this.troubled.get(remote);
      if (trouble?.kind === "paused-auth") continue;
      const delayMs = trouble ? trouble.waitMs : this.options.intervalMs;
      next = next === null ? delayMs : Math.min(next, delayMs);
    }
    return next;
  }

  elapse(ms: number): void {
    for (const trouble of this.troubled.values()) {
      if (trouble.kind === "backoff") trouble.waitMs -= ms;
    }
  }

  reset(): void {
    this.troubled.clear();
  }
}
