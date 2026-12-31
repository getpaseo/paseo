import type { WorkspaceGitRuntimeSnapshot } from "./workspace-git-service.js";

/** How long an answered lookup serves further refreshes of the same commit. */
const FORGE_REFRESH_MIN_INTERVAL_MS = 5_000;

interface WorkspaceForgeRefresherDependencies {
  /** Reads the checkout and asks its forge. */
  lookUp(cwd: string): Promise<WorkspaceGitRuntimeSnapshot>;
  /** Reads the checkout, with the forge state already known for it. Never asks the forge. */
  readLocal(cwd: string): Promise<WorkspaceGitRuntimeSnapshot>;
  nowMs(): number;
}

interface RefreshRun {
  current: Promise<WorkspaceGitRuntimeSnapshot>;
  /** Shared by callers that arrived after `current` read the checkout. */
  next: Promise<WorkspaceGitRuntimeSnapshot> | null;
}

/**
 * Keeps refreshes from many callers from becoming as many forge lookups, without ever answering
 * for a branch, commit or remote the checkout has left.
 */
export class WorkspaceForgeRefresher {
  private readonly runs = new Map<string, RefreshRun>();
  private readonly answered = new Map<
    string,
    { snapshot: WorkspaceGitRuntimeSnapshot; atMs: number }
  >();

  constructor(private readonly deps: WorkspaceForgeRefresherDependencies) {}

  refresh(cwd: string): Promise<WorkspaceGitRuntimeSnapshot> {
    const run = this.runs.get(cwd);
    if (!run) {
      return this.start(cwd);
    }
    const startNext = () => this.start(cwd);
    run.next ??= run.current.then(startNext, startNext);
    return run.next;
  }

  private start(cwd: string): Promise<WorkspaceGitRuntimeSnapshot> {
    const current = this.readOrLookUp(cwd).finally(() => {
      if (this.runs.get(cwd)?.current === current) {
        this.runs.delete(cwd);
      }
    });
    this.runs.set(cwd, { current, next: null });
    return current;
  }

  private async readOrLookUp(cwd: string): Promise<WorkspaceGitRuntimeSnapshot> {
    this.forgetExpired();
    const answered = this.answered.get(cwd);
    if (answered) {
      const local = await this.deps.readLocal(cwd);
      if (isSameLookup(local, answered.snapshot)) {
        return local;
      }
    }
    const snapshot = await this.deps.lookUp(cwd);
    this.answered.set(cwd, { snapshot, atMs: this.deps.nowMs() });
    return snapshot;
  }

  private forgetExpired(): void {
    const nowMs = this.deps.nowMs();
    for (const [cwd, { atMs }] of this.answered) {
      if (nowMs - atMs >= FORGE_REFRESH_MIN_INTERVAL_MS) {
        this.answered.delete(cwd);
      }
    }
  }
}

function isSameLookup(a: WorkspaceGitRuntimeSnapshot, b: WorkspaceGitRuntimeSnapshot): boolean {
  return (
    a.git.currentBranch === b.git.currentBranch &&
    a.git.headSha === b.git.headSha &&
    a.git.remoteUrl === b.git.remoteUrl
  );
}
