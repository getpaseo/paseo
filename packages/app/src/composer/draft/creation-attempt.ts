import { withLocalCreationAdmissionLock } from "./creation-admission-lock.local";
import type {
  CreateAgentRequestOptions,
  CreateWorkspaceRequestOptions,
} from "@getpaseo/client/internal/daemon-client";
import { z } from "zod";
import {
  WorkspaceDescriptorPayloadSchema,
  CreationSnapshotSchema,
  UploadedFileAttachmentSchema,
  type UploadedFileAttachment,
  type CreationSnapshot,
  type AgentSnapshotPayload,
  type WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { draftCreationKey } from "./creation-key";

interface Storage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const AttemptSchema = z.object({
  kind: z.enum(["agent", "workspace"]),
  key: z.string(),
  outcome: z.enum(["pending", "failed", "unknown", "completed"]),
  revision: z.number().int().nonnegative(),
  error: z.string().nullable(),
  agentRequested: z.boolean().optional(),
  rejectedRevision: z.number().int().nonnegative().optional(),
});
type Attempt = z.infer<typeof AttemptSchema>;
const RecordSchema = z.object({
  admissionRevision: z.number().int().nonnegative().optional(),
  attempt: AttemptSchema.nullable(),
  worktreeSlug: z.string().optional(),
  workspace: WorkspaceDescriptorPayloadSchema.optional(),
  workspacePlacementKey: z.string().optional(),
  replacedWorkspaceId: z.string().optional(),
  agentIntentKey: z.string().optional(),
});
type Record = z.infer<typeof RecordSchema>;

function workspaceRequest(request: object): CreateWorkspaceRequestOptions {
  return ("request" in request ? request.request : request) as CreateWorkspaceRequestOptions;
}

function workspacePlacementKey(request: object): string {
  return draftCreationKey("workspace-placement", {
    source: workspaceRequest(request).source ?? null,
  });
}

interface Scope {
  key: string;
  record: Record;
  operation: Promise<void>;
  admission: Promise<void>;
  writes: Promise<void>;
}

interface Dependencies {
  withLock?: typeof withLocalCreationAdmissionLock;
  storage: Storage;
  outcomeUnknownMessage: () => string;
  isNotSent: (error: unknown) => boolean;
  onPersistenceError: (error: unknown) => void;
}

interface Identity {
  serverId: string;
  draftId: string;
}

type ObserveCreation = (
  kind: CreationSnapshot["kind"],
  key: string,
  onEvent: (snapshot: CreationSnapshot) => boolean,
) => Promise<CreationSnapshot | null>;

interface WorkspaceRetryInput extends Identity {
  request: object;
  validateNewWorkspace?: () => void;
  host?: {
    fetchWorkspace(id: string): Promise<WorkspaceDescriptorPayload | null>;
    listProjects(): Promise<{ projects: { projectId: string; projectRootPath: string }[] }>;
  };
  observe?: ObserveCreation;
  onReuse?: (admissionRevision: number) => void;
}

type WorkspaceRetry =
  | { kind: "create" }
  | { kind: "replay" }
  | { kind: "reuse"; workspace: WorkspaceDescriptorPayload };

interface CreationOptions {
  idempotencyKey: string;
  onEvent: (snapshot: CreationSnapshot) => void;
}

interface Submission<Result> extends Identity {
  kind: Attempt["kind"];
  request: object;
  onEvent?: (snapshot: CreationSnapshot) => void;
  send: (options: CreationOptions) => Promise<Result>;
  onAdmitted?: (refreshDestination: boolean, admissionRevision: number) => Promise<void>;
}

interface SubmissionProgress {
  latest?: CreationSnapshot;
  observers: Set<(snapshot: CreationSnapshot) => void>;
}

function notifyObserver(
  observer: (snapshot: CreationSnapshot) => void,
  snapshot: CreationSnapshot,
) {
  try {
    observer(snapshot);
  } catch {
    // A progress consumer cannot control creation or other consumers' progress.
  }
}

function requestsAgent(input: Pick<Submission<unknown>, "kind" | "request">): boolean {
  return input.kind === "agent" || workspaceRequest(input.request).agent != null;
}

function isStandaloneReplay(attempt: Attempt, draftId: string, request: object): boolean {
  return attempt.kind === "agent" && attempt.key === draftCreationKey(draftId, request);
}

function workspaceKey(record: Record, input: Identity & { request: object }): string {
  return draftCreationKey(
    input.draftId,
    record.replacedWorkspaceId
      ? { request: input.request, replaces: record.replacedWorkspaceId }
      : input.request,
  );
}

function shouldRefreshDestination(input: { kind: Attempt["kind"]; previous: Record }): boolean {
  const { kind, previous } = input;
  if (previous.attempt) return previous.attempt.outcome === "failed";
  // Replacement recovery clears the failed attempt while keeping its destination draft.
  return kind === "workspace" && previous.replacedWorkspaceId !== undefined;
}

// Re-registration can change the project ID, but never relax branch, host or isolation.
function matchesRetainedSource(record: Record, input: WorkspaceRetryInput): boolean {
  const source = workspaceRequest(input.request).source;
  const ready = record.workspace;
  if (!source || !("projectId" in source) || !ready?.projectId || !ready.projectRootPath)
    return false;
  const root = source.kind === "directory" ? source.path : source.cwd;
  return (
    root === ready.projectRootPath &&
    !!source.projectId &&
    record.workspacePlacementKey ===
      workspacePlacementKey({ source: { ...source, projectId: ready.projectId } })
  );
}

function validateLiveWorkspace(
  ready: WorkspaceDescriptorPayload,
  live: WorkspaceDescriptorPayload,
  projectId: string | undefined,
) {
  if (
    live.id !== ready.id ||
    live.archivingAt ||
    live.projectId !== projectId ||
    live.projectRootPath !== ready.projectRootPath ||
    live.workspaceDirectory !== ready.workspaceDirectory ||
    live.workspaceKind !== ready.workspaceKind ||
    (ready.branch && live.branch !== ready.branch)
  ) {
    throw new Error("Workspace placement has changed. Check the selected project and branch.");
  }
}

function receiptForWorkspaceRetry(record: Record, input: WorkspaceRetryInput): Attempt | undefined {
  const prior = record.attempt;
  if (!prior || prior.outcome === "failed" || prior.key === workspaceKey(record, input))
    return undefined;
  if (
    record.workspace &&
    input.host &&
    matchesRetainedSource(record, input) &&
    record.workspacePlacementKey !== workspacePlacementKey(input.request) &&
    (prior.outcome === "pending" || prior.outcome === "unknown")
  )
    return prior;
  // Chat retries reconcile separately; cached readiness cannot settle a workspace-only retry.
  if (
    record.workspace &&
    (requestsAgent({ kind: "workspace", request: input.request }) ||
      prior.agentRequested === false ||
      (prior.outcome !== "pending" && prior.outcome !== "unknown"))
  )
    return undefined;
  if (!record.workspace && prior.kind !== "workspace") return undefined;
  return prior;
}

function canStartFirstAgent(
  previous: Record,
  input: Pick<Submission<unknown>, "kind" | "request">,
): boolean {
  return (
    previous.attempt?.kind === "workspace" &&
    previous.attempt.agentRequested === false &&
    input.kind === "agent" &&
    previous.workspace !== undefined &&
    "workspaceId" in input.request &&
    input.request.workspaceId === previous.workspace.id
  );
}

function matchesWorkspaceAgentIntent(record: Record, request: object): boolean {
  return (
    record.workspace !== undefined &&
    record.agentIntentKey !== undefined &&
    record.agentIntentKey === agentIntent(request, record.workspace.workspaceDirectory)
  );
}

function agentIntent(request: object, root: string): string | undefined {
  const { workspaceId: _workspaceId, ...agent } = request as CreateAgentRequestOptions;
  if (!agent.config || (!agent.config.cwd && root)) return undefined;
  const cwd = agent.config.cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (cwd !== base && !cwd.startsWith(`${base}/`)) return undefined;
  return draftCreationKey("agent-intent", {
    ...agent,
    config: {
      ...agent.config,
      cwd: cwd.slice(base.length),
      providerOptions: agent.config.providerOptions ?? {},
    },
  });
}

function workspaceAgentIntent(request: object): string | undefined {
  const input = workspaceRequest(request);
  if (!input.agent || !input.source) return undefined;
  if (input.source.kind === "managed_directory") return agentIntent(input.agent, "");
  const root = input.source.kind === "directory" ? input.source.path : input.source.cwd;
  return root ? agentIntent(input.agent, root) : undefined;
}

export class DraftCreationOutcomeUnknownError extends Error {
  constructor(
    readonly previous: Attempt,
    message: string,
  ) {
    super(message);
    this.name = "DraftCreationOutcomeUnknownError";
  }
}

/** Admission blocks on storage; progress persistence never replaces the host's result. */
export function createDraftCreations(deps: Dependencies) {
  const withLock = deps.withLock ?? withLocalCreationAdmissionLock;
  const scopes = new Map<string, Promise<Scope>>();
  const pendingImageUploads = new Map<string, Promise<UploadedFileAttachment | undefined>>();
  const inFlight = new Map<string, { result: Promise<unknown>; progress: SubmissionProgress }>();

  /** Upload handles are request identity: persist them before admitting a creation. */
  async function imageUpload(
    input: Identity & {
      image: object;
      upload: () => Promise<UploadedFileAttachment | undefined>;
    },
  ): Promise<UploadedFileAttachment | undefined> {
    const key = `draft-creation-image:${JSON.stringify([input.serverId, input.draftId, draftCreationKey("image", input.image)])}`;
    const existing = pendingImageUploads.get(key);
    if (existing) return existing;
    const pending = withLock(key, async () => {
      const stored = await deps.storage.getItem(key);
      if (stored !== null) return UploadedFileAttachmentSchema.parse(JSON.parse(stored));
      const uploaded = await input.upload();
      if (uploaded) await deps.storage.setItem(key, JSON.stringify(uploaded));
      return uploaded;
    });
    pendingImageUploads.set(key, pending);
    try {
      return await pending;
    } finally {
      pendingImageUploads.delete(key);
    }
  }

  function scopeFor(identity: Identity): Promise<Scope> {
    const key = `draft-creation:${JSON.stringify([identity.serverId, identity.draftId])}`;
    const existing = scopes.get(key);
    if (existing) return existing;
    const loaded = deps.storage.getItem(key).then(
      (stored): Scope => ({
        key,
        record: stored === null ? { attempt: null } : RecordSchema.parse(JSON.parse(stored)),
        operation: Promise.resolve(),
        admission: Promise.resolve(),
        writes: Promise.resolve(),
      }),
    );
    scopes.set(key, loaded);
    void loaded.catch(() => scopes.delete(key));
    return loaded;
  }

  async function refresh(scope: Scope): Promise<void> {
    const stored = await deps.storage.getItem(scope.key);
    scope.record = stored === null ? { attempt: null } : RecordSchema.parse(JSON.parse(stored));
  }

  function serialize<Result>(
    scope: Scope,
    run: () => Promise<Result>,
    lock: "operation" | "admission" = "operation",
  ): Promise<Result> {
    const result = scope[lock].then(async () => {
      if (lock !== "admission") return run();
      await scope.writes;
      return withLock(scope.key, async () => {
        await refresh(scope);
        return run();
      });
    });
    scope[lock] = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function checkpoint(scope: Scope, record: Record): void {
    scope.record = record;
    scope.writes = scope.writes
      .then(() =>
        withLock(scope.key, async () => {
          const stored = await deps.storage.getItem(scope.key);
          const latest: Record =
            stored === null ? { attempt: null } : RecordSchema.parse(JSON.parse(stored));
          const sameKey = latest.attempt?.key === record.attempt?.key;
          // Completion settles the daemon key even if a peer retried that same key.
          const completion = sameKey && record.attempt?.outcome === "completed";
          if (
            (!completion && latest.admissionRevision !== record.admissionRevision) ||
            !sameKey ||
            (latest.attempt?.revision ?? 0) > (record.attempt?.revision ?? 0)
          ) {
            if (scope.record.admissionRevision === record.admissionRevision) scope.record = latest;
            return;
          }
          const updatedRecord = {
            ...latest,
            ...record,
            admissionRevision: latest.admissionRevision,
            workspace: record.workspace ?? latest.workspace,
            worktreeSlug: record.worktreeSlug ?? latest.worktreeSlug,
          };
          await deps.storage.setItem(scope.key, JSON.stringify(updatedRecord));
          if (scope.record.admissionRevision === record.admissionRevision)
            scope.record = updatedRecord;
        }),
      )
      .catch(deps.onPersistenceError);
  }

  async function restore(scope: Scope, record: Record, admissionRevision: number): Promise<void> {
    await scope.writes;
    await withLock(scope.key, async () => {
      await refresh(scope);
      if (
        scope.record.admissionRevision !== admissionRevision ||
        scope.record.attempt?.outcome === "completed"
      )
        return;
      const restored = {
        ...record,
        admissionRevision,
        workspace: scope.record.workspace ?? record.workspace,
      };
      await deps.storage.setItem(scope.key, JSON.stringify(restored));
      scope.record = restored;
    });
  }

  function acceptSnapshot(
    scope: Scope,
    snapshot: CreationSnapshot,
    authoritative = false,
  ): boolean {
    const current = scope.record.attempt;
    if (!current) return false;
    const matches = snapshot.kind === current.kind && snapshot.idempotencyKey === current.key;
    const replayedFailure =
      current.outcome === "pending" &&
      snapshot.phase === "failed" &&
      snapshot.outcomeUnknown === false &&
      snapshot.revision === current.revision;
    if (
      !matches ||
      (!authoritative && snapshot.revision < current.revision) ||
      (!authoritative && replayedFailure)
    )
      return false;
    let outcome: Attempt["outcome"] = "pending";
    if (snapshot.phase === "completed") outcome = "completed";
    if (snapshot.phase === "failed") {
      outcome = snapshot.outcomeUnknown === false ? "failed" : "unknown";
    }
    checkpoint(scope, {
      ...scope.record,
      workspace: snapshot.workspace ?? scope.record.workspace,
      attempt: {
        kind: snapshot.kind,
        key: snapshot.idempotencyKey,
        outcome,
        revision: snapshot.revision,
        error: snapshot.error,
        agentRequested: current.agentRequested,
      },
    });
    return true;
  }

  function acceptObservedSnapshot(scope: Scope, snapshot: CreationSnapshot): boolean {
    const prior = scope.record.attempt;
    if (
      prior?.outcome === "pending" &&
      prior.rejectedRevision !== undefined &&
      snapshot.phase === "failed" &&
      snapshot.revision <= prior.rejectedRevision
    )
      return false;
    return acceptSnapshot(scope, snapshot, true);
  }

  async function worktreeSlug(input: Identity & { proposed: string }): Promise<string> {
    const scope = await scopeFor(input);
    return serialize(
      scope,
      async () => {
        if (scope.record.worktreeSlug) return scope.record.worktreeSlug;
        const record = { ...scope.record, worktreeSlug: input.proposed };
        await deps.storage.setItem(scope.key, JSON.stringify(record));
        scope.record = record;
        return input.proposed;
      },
      "admission",
    );
  }

  function reuseWorkspace(
    input: WorkspaceRetryInput,
    retained: Record,
    workspace: WorkspaceDescriptorPayload,
  ): WorkspaceRetry {
    input.onReuse?.(retained.admissionRevision ?? 0);
    return { kind: "reuse", workspace };
  }

  async function recoverPlacement(
    scope: Scope,
    retained: Record,
    input: WorkspaceRetryInput,
  ): Promise<WorkspaceRetry | null> {
    const prior = retained.attempt;
    const ready = retained.workspace;
    if (
      input.host &&
      ready &&
      prior?.outcome === "failed" &&
      matchesRetainedSource(retained, input)
    ) {
      const source = workspaceRequest(input.request).source;
      if (!("projectId" in source)) throw new Error("Expected a project checkout");
      const live = await input.host.fetchWorkspace(ready.id);
      if (live) {
        validateLiveWorkspace(ready, live, source.projectId);
        if (live.projectId !== ready.projectId) return reuseWorkspace(input, retained, live);
      } else {
        const { projects } = await input.host.listProjects();
        const matches = projects.filter(
          (project) => project.projectRootPath === ready.projectRootPath,
        );
        if (
          matches.length !== 1 ||
          matches[0]?.projectId !== source.projectId ||
          (ready.projectId !== source.projectId &&
            projects.some((project) => project.projectId === ready.projectId))
        ) {
          throw new Error(
            "Workspace placement has changed. Check the selected project and branch.",
          );
        }
        input.validateNewWorkspace?.();
        // Keep the draft and its attachments. Retire only the dead workspace receipt.
        await serialize(
          scope,
          async () => {
            const current = scope.record;
            if (
              current.admissionRevision !== retained.admissionRevision ||
              current.workspace?.id !== ready.id ||
              current.attempt?.key !== prior.key ||
              current.attempt.outcome !== "failed" ||
              current.attempt.revision !== prior.revision
            )
              throw new DraftCreationOutcomeUnknownError(prior, deps.outcomeUnknownMessage());
            const next: Record = {
              admissionRevision: (current.admissionRevision ?? 0) + 1,
              attempt: null,
              replacedWorkspaceId: ready.id,
              worktreeSlug: current.worktreeSlug,
            };
            await deps.storage.setItem(scope.key, JSON.stringify(next));
            scope.record = next;
          },
          "admission",
        );
        return { kind: "create" };
      }
    }
    return null;
  }

  async function workspaceRetry(input: WorkspaceRetryInput): Promise<WorkspaceRetry> {
    const scope = await scopeFor(input);
    await scope.writes;
    await refresh(scope);
    const observe = input.observe;
    // Identical retries must reach the in-flight coalescer without waiting on observation.
    if (observe && receiptForWorkspaceRetry(scope.record, input)) {
      await serialize(scope, async () => {
        await scope.writes;
        const prior = receiptForWorkspaceRetry(scope.record, input);
        if (!prior) return;
        const snapshot = await observe(prior.kind, prior.key, (update) =>
          acceptObservedSnapshot(scope, update),
        );
        await scope.writes;
        if (snapshot?.kind !== prior.kind || snapshot.idempotencyKey !== prior.key)
          throw new DraftCreationOutcomeUnknownError(prior, deps.outcomeUnknownMessage());
        const conclusiveFailure = snapshot.phase === "failed" && snapshot.outcomeUnknown === false;
        if (!scope.record.workspace && !conclusiveFailure)
          throw new DraftCreationOutcomeUnknownError(prior, deps.outcomeUnknownMessage());
      });
    }
    if (!scope.record.workspace) {
      // A retained receipt can own the branch even when its local readiness checkpoint was lost.
      const prior = scope.record.attempt;
      if (!prior || prior.outcome === "failed") input.validateNewWorkspace?.();
      return { kind: "create" };
    }
    const retained = scope.record;
    const workspace = scope.record.workspace;
    const prior = retained.attempt;
    const recovery = await recoverPlacement(scope, retained, input);
    if (recovery) return recovery;
    const sameRequest = prior?.kind === "workspace" && prior.key === workspaceKey(retained, input);
    if (sameRequest) return { kind: "replay" };
    // A terminal/empty launch would retire the draft ID on success. It must not
    // detach saved chat content from an agent whose outcome is still unresolved.
    const workspaceOnly = !requestsAgent({ kind: "workspace", request: input.request });
    if (
      workspaceOnly &&
      prior?.agentRequested !== false &&
      (prior?.outcome === "pending" || prior?.outcome === "unknown")
    ) {
      throw new DraftCreationOutcomeUnknownError(prior, deps.outcomeUnknownMessage());
    }
    if (scope.record.workspacePlacementKey !== workspacePlacementKey(input.request)) {
      throw new Error(
        "Workspace placement has changed. Restore the original project, branch, and isolation, or open a new draft.",
      );
    }
    return reuseWorkspace(input, retained, workspace);
  }

  async function reconcileWorkspace(
    input: Identity & {
      workspaceId: string;
      request: object;
      observe: ObserveCreation;
      onConclusiveFailure?: () => void;
    },
  ): Promise<AgentSnapshotPayload | undefined> {
    const scope = await scopeFor(input);
    return serialize(scope, async () => {
      await scope.writes;
      await refresh(scope);
      const prior = scope.record.attempt;
      if (!prior || prior.agentRequested === false) return undefined;
      if (prior.outcome === "failed") {
        input.onConclusiveFailure?.();
        return undefined;
      }
      if (isStandaloneReplay(prior, input.draftId, input.request)) return undefined;
      const snapshot = await input.observe(prior.kind, prior.key, (update) =>
        acceptObservedSnapshot(scope, update),
      );
      await scope.writes;
      if (snapshot?.kind !== prior.kind || snapshot.idempotencyKey !== prior.key)
        throw new DraftCreationOutcomeUnknownError(prior, deps.outcomeUnknownMessage());
      const ready = scope.record.workspace;
      if (prior.kind === "workspace" && (!ready || ready.id !== input.workspaceId))
        throw new DraftCreationOutcomeUnknownError(prior, deps.outcomeUnknownMessage());
      if (snapshot.phase === "failed" && snapshot.outcomeUnknown === false) return undefined;
      if (
        snapshot.phase === "completed" &&
        snapshot.agent &&
        prior.kind === "workspace" &&
        matchesWorkspaceAgentIntent(scope.record, input.request)
      )
        return snapshot.agent;
      throw new DraftCreationOutcomeUnknownError(
        scope.record.attempt ?? prior,
        deps.outcomeUnknownMessage(),
      );
    });
  }

  async function retireWorkspace(
    input: Identity & {
      workspaceId: string;
      admissionRevision?: number;
      retire: () => void | Promise<void>;
    },
  ): Promise<boolean> {
    const scope = await scopeFor(input);
    return serialize(
      scope,
      async () => {
        if (
          input.admissionRevision !== undefined &&
          input.admissionRevision !== (scope.record.admissionRevision ?? 0)
        )
          return false;
        const prior = scope.record.attempt;
        // COMPAT(creationLifecycle): added in v0.18.2, remove after 2027-06-01.
        // A retained workspace with no attempt is the legacy agent-not-sent rollback.
        const canRetire = prior
          ? (prior.kind === "workspace" && prior.agentRequested === false) ||
            prior.outcome === "failed" ||
            prior.outcome === "completed"
          : scope.record.workspace !== undefined;
        if (!canRetire || scope.record.workspace?.id !== input.workspaceId) return false;
        await input.retire();
        return true;
      },
      "admission",
    );
  }

  async function submit<Result>(input: Submission<Result>): Promise<Result> {
    const scope = await scopeFor(input);
    const key =
      input.kind === "workspace"
        ? workspaceKey(scope.record, input)
        : draftCreationKey(input.draftId, input.request);
    const identity = JSON.stringify([scope.key, input.kind, key]);
    const pending = inFlight.get(identity);
    if (pending) {
      if (input.onEvent) {
        pending.progress.observers.add(input.onEvent);
        if (pending.progress.latest) notifyObserver(input.onEvent, pending.progress.latest);
      }
      return pending.result as Promise<Result>;
    }
    const progress: SubmissionProgress = {
      observers: new Set(input.onEvent ? [input.onEvent] : []),
    };
    const result = executeSubmission(scope, input, key, (snapshot) => {
      progress.latest = snapshot;
      for (const observer of progress.observers) notifyObserver(observer, snapshot);
    });
    inFlight.set(identity, { result, progress });
    const release = () => {
      if (inFlight.get(identity)?.result === result) inFlight.delete(identity);
    };
    void result.then(release, release);
    return result;
  }

  async function executeSubmission<Result>(
    scope: Scope,
    input: Submission<Result>,
    key: string,
    notify: (snapshot: CreationSnapshot) => void,
  ): Promise<Result> {
    return serialize(scope, async () => {
      const admitted = await serialize(
        scope,
        async () => {
          const previous = scope.record;
          const prior = previous.attempt;
          if (input.kind === "workspace" && workspaceKey(previous, input) !== key)
            throw new Error("The draft changed during recovery. Retry from the current draft.");
          const sameRequest = prior?.key === key && prior.kind === input.kind;
          const firstAgentInReadyWorkspace = canStartFirstAgent(previous, input);
          if (prior && prior.outcome !== "failed" && !sameRequest && !firstAgentInReadyWorkspace) {
            throw new DraftCreationOutcomeUnknownError(prior, deps.outcomeUnknownMessage());
          }
          const admissionRevision = (previous.admissionRevision ?? 0) + 1;
          await input.onAdmitted?.(
            shouldRefreshDestination({ kind: input.kind, previous }),
            admissionRevision,
          );
          const revision = sameRequest ? prior.revision : 0;
          let rejectedRevision = sameRequest ? prior.rejectedRevision : undefined;
          if (sameRequest && prior.outcome === "failed") rejectedRevision = prior.revision;
          const attempt: Attempt = {
            kind: input.kind,
            key,
            outcome: "pending",
            revision,
            rejectedRevision,
            error: null,
            agentRequested: requestsAgent(input),
          };
          const pending = {
            ...previous,
            admissionRevision,
            attempt,
            ...(input.kind === "workspace"
              ? {
                  workspacePlacementKey: workspacePlacementKey(input.request),
                  agentIntentKey: workspaceAgentIntent(input.request),
                }
              : {}),
          };
          try {
            await deps.storage.setItem(scope.key, JSON.stringify(pending));
          } catch (error) {
            // A rejected storage write may have committed. Undo it before allowing an edited retry.
            const restored = { ...previous, admissionRevision: pending.admissionRevision };
            await deps.storage.setItem(scope.key, JSON.stringify(restored));
            scope.record = restored;
            throw error;
          }
          scope.record = pending;

          return { previous, key, admissionRevision: pending.admissionRevision };
        },
        "admission",
      );

      const onEvent = (snapshot: CreationSnapshot) => {
        if (
          scope.record.admissionRevision === admitted.admissionRevision &&
          acceptSnapshot(scope, snapshot)
        )
          notify(snapshot);
      };

      try {
        const result = await input.send({ idempotencyKey: admitted.key, onEvent });
        if (result && typeof result === "object" && "creation" in result) {
          const snapshot = CreationSnapshotSchema.safeParse(result.creation);
          if (snapshot.success && scope.record.admissionRevision === admitted.admissionRevision)
            acceptSnapshot(scope, snapshot.data, true);
        }
        return result;
      } catch (error) {
        if (deps.isNotSent(error)) {
          // COMPAT(creationLifecycle): added in v0.18.2, remove after 2027-06-01.
          // Legacy workspace creation sends the agent separately. Its local rejection cannot
          // undo a confirmed workspace or prove an earlier admission was never sent.
          const stagedWorkspace = scope.record.workspace && !admitted.previous.workspace;
          await restore(
            scope,
            stagedWorkspace
              ? { ...scope.record, attempt: admitted.previous.attempt }
              : admitted.previous,
            admitted.admissionRevision,
          );
        }
        throw error;
      } finally {
        await scope.writes;
      }
    });
  }

  return { submit, worktreeSlug, workspaceRetry, reconcileWorkspace, retireWorkspace, imageUpload };
}
