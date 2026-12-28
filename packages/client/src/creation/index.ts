import type {
  AgentSnapshotPayload,
  CreationSnapshot,
  WorkspaceCreateResponse,
} from "@getpaseo/protocol/messages";
import type { CreateAgentRequestOptions, CreateWorkspaceRequestOptions } from "../daemon-client.js";

/** This transmission failed before creation dispatch, including dispatcher authorization denial. */
export class CreationNotSentError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "CreationNotSentError";
  }
}

type Kind = CreationSnapshot["kind"];
type Observer = (snapshot: CreationSnapshot) => void;
export interface CreationResult {
  agent?: AgentSnapshotPayload | null;
  workspace?: WorkspaceCreateResponse["payload"]["workspace"];
  creation?: CreationSnapshot;
  error: string | null;
  errorCode?: string;
  setupTerminalId?: string | null;
  setupSkippedReason?: string;
  requestId?: string;
}
interface Dependencies {
  supports: (feature: "creationLifecycle" | "agentRequestReceipts") => boolean;
  requestId: () => string;
  /** Throws the transport error when there is no connected host. */
  requireHost: () => void;
  request: (kind: Kind, input: Record<string, unknown>) => Promise<CreationResult>;
  observe: (
    kind: Kind,
    key: string,
    next: (snapshot: CreationSnapshot | null) => void,
    error: (error: unknown) => void,
  ) => () => void;
  legacyAgent: (input: CreateAgentRequestOptions) => Promise<AgentSnapshotPayload>;
  legacyWorkspace: (
    input: CreateWorkspaceRequestOptions,
  ) => Promise<WorkspaceCreateResponse["payload"]>;
}
interface Operation {
  kind: Kind;
  key: string;
  fingerprint: string;
  input: Record<string, unknown>;
  observers: Set<Observer>;
  snapshot?: CreationSnapshot;
  result: Promise<CreationResult>;
  resolve: (result: CreationResult) => void;
  reject: (error: Error) => void;
  settled: boolean;
  modern: boolean;
  recovering: boolean;
  pendingRequests: number;
  mayHaveBeenSent: boolean;
  stopObserving?: () => void;
}

/** Client-owned observation and compatibility. UI callbacks never advance creation. */
export class CreationClient {
  private readonly operations = new Map<string, Operation>();
  private readonly requests = new Set<Promise<void>>();
  constructor(private readonly deps: Dependencies) {}

  createAgent(input: CreateAgentRequestOptions): Promise<CreationResult> {
    const { onEvent, ...request } = input;
    return this.start("agent", request, onEvent, () => this.legacyAgent(request));
  }
  createWorkspace(input: CreateWorkspaceRequestOptions): Promise<CreationResult> {
    const { onEvent, ...request } = input;
    return this.start("workspace", request, onEvent, async (operation) => {
      if (request.workspaceId || request.agent?.agentId) this.rejectCallerSelectedIds();
      const { agent, ...workspaceInput } = request;
      let sourceCwd: string | undefined;
      if (request.source.kind === "directory") {
        sourceCwd = request.source.path;
      } else if (request.source.kind === "worktree") {
        sourceCwd = request.source.cwd;
      }
      const relativeCwd =
        agent && sourceCwd ? relativeDirectory(agent.config!.cwd, sourceCwd) : undefined;
      const workspace = await this.deps.legacyWorkspace(workspaceInput);
      if (workspace.error || !workspace.workspace) {
        let creation = workspace.creation;
        // COMPAT(creationLifecycle): added in v0.18.2, remove after 2027-06-01.
        if (
          !creation &&
          workspace.error &&
          [
            "unknown_branch",
            "invalid_branch_name",
            "branch_already_checked_out",
            "missing_checkout_target",
          ].includes(workspace.errorCode ?? "")
        ) {
          creation = {
            kind: "workspace",
            idempotencyKey: operation.key,
            revision: 1,
            phase: "failed",
            workspaceId: null,
            agentId: null,
            error: workspace.error,
            errorCode: workspace.errorCode,
            outcomeUnknown: false,
          };
        }
        if (creation) this.receive(creation);
        return { ...workspace, ...(creation ? { creation } : {}) };
      }
      this.receive({
        kind: "workspace",
        idempotencyKey: operation.key,
        revision: 1,
        phase: "workspace_ready",
        workspaceId: workspace.workspace.id,
        agentId: null,
        workspace: workspace.workspace,
        setupSkippedReason: workspace.setupSkippedReason,
        error: null,
      });
      if (!agent) return workspace;
      const cwd =
        request.source.kind === "managed_directory"
          ? workspace.workspace.workspaceDirectory!
          : `${workspace.workspace.workspaceDirectory!.replace(/[\\/]+$/, "")}${
              relativeCwd ??
              relativeDirectory(agent.config!.cwd, workspace.workspace.projectRootPath ?? "")
            }`;
      const created = await this.legacyAgent({
        ...agent,
        config: { ...agent.config!, cwd },
        workspaceId: workspace.workspace.id,
        idempotencyKey: `${operation.key}:agent`,
      });
      return { ...workspace, agent: created.agent };
    });
  }

  private rejectCallerSelectedIds(): never {
    this.deps.requireHost();
    throw new Error("Update the host to use caller-selected creation IDs.");
  }

  private async legacyAgent(input: CreateAgentRequestOptions): Promise<CreationResult> {
    if (input.agentId) this.rejectCallerSelectedIds();
    const { idempotencyKey: _key, ...unkeyed } = input;
    const hasPrompt = Boolean(
      input.initialPrompt || input.images?.length || input.attachments?.length,
    );
    // COMPAT(creationLifecycle): added in v0.8.0, remove after 2027-03-11 once the daemon floor supports creationLifecycle.
    // Preserve the original create-and-prompt RPC: old hosts use its prompt for
    // titles, creation context and startup. Their keyed create cannot accept it.
    const request = !hasPrompt && this.deps.supports("agentRequestReceipts") ? input : unkeyed;
    return { agent: await this.deps.legacyAgent(request), error: null };
  }

  private start(
    kind: Kind,
    input: Record<string, unknown>,
    observer: Observer | undefined,
    legacy: (operation: Operation) => Promise<CreationResult>,
  ): Promise<CreationResult> {
    const key =
      typeof input.idempotencyKey === "string" ? input.idempotencyKey : this.deps.requestId();
    const identity = JSON.stringify([kind, key]);
    const { requestId: _requestId, ...intent } = input;
    const fingerprint = JSON.stringify(intent, (_key, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value,
    );
    const previous = this.operations.get(identity);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        return Promise.reject(new Error(`${kind}_request_key_conflict`));
      if (observer) {
        previous.observers.add(observer);
        if (previous.snapshot) this.notify(observer, previous.snapshot);
      }
      return previous.result;
    }
    let resolve!: Operation["resolve"];
    let reject!: Operation["reject"];
    const result = new Promise<CreationResult>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const operation: Operation = {
      kind,
      key,
      input: { ...input, idempotencyKey: key },
      fingerprint,
      observers: new Set(observer ? [observer] : []),
      result,
      resolve,
      reject,
      settled: false,
      modern: this.deps.supports("creationLifecycle"),
      recovering: false,
      pendingRequests: 0,
      mayHaveBeenSent: false,
    };
    this.operations.set(identity, operation);
    if (operation.modern) void this.submit(operation);
    else
      void this.trackRequest(
        legacy(operation).then(
          (value) => this.finish(operation, value),
          (error) => this.fail(operation, error),
        ),
      );
    return result;
  }

  private trackRequest(request: Promise<void>): Promise<void> {
    this.requests.add(request);
    void request.then(
      () => this.requests.delete(request),
      () => this.requests.delete(request),
    );
    return request;
  }

  /** Propagate transport shutdown failures before closing unresolved observations. */
  async settleRequests(): Promise<void> {
    await Promise.all(this.requests);
  }

  private submit(operation: Operation): Promise<void> {
    return this.trackRequest(this.execute(operation));
  }

  private async execute(operation: Operation): Promise<void> {
    operation.pendingRequests++;
    try {
      const result = await this.deps.request(operation.kind, {
        ...operation.input,
        subscribe: true,
      });
      operation.mayHaveBeenSent = true;
      if (result.creation) this.receive(result.creation);
      this.finish(operation, result);
    } catch (error) {
      // Not-sent proof belongs to one transmission, not to earlier automatic replays.
      const notSent = error instanceof CreationNotSentError;
      if (!notSent) operation.mayHaveBeenSent = true;
      const failure =
        notSent && (operation.mayHaveBeenSent || operation.pendingRequests > 1)
          ? new Error(error.message, { cause: error })
          : error;
      if (
        operation.settled ||
        (error instanceof Error && "code" in error && error.code === "DAEMON_CONNECTION_LOST")
      )
        return;
      this.fail(operation, failure);
    } finally {
      operation.pendingRequests--;
    }
  }
  receive(snapshot: CreationSnapshot): void {
    const operation = this.operations.get(JSON.stringify([snapshot.kind, snapshot.idempotencyKey]));
    if (!operation || (operation.snapshot && operation.snapshot.revision > snapshot.revision))
      return;
    if (operation.snapshot?.revision !== snapshot.revision) {
      operation.snapshot = snapshot;
      for (const observer of operation.observers) this.notify(observer, snapshot);
    }
    if (operation.recovering && (snapshot.phase === "completed" || snapshot.phase === "failed")) {
      this.finish(operation, {
        agent: snapshot.agent,
        workspace: snapshot.workspace,
        creation: snapshot,
        setupSkippedReason: snapshot.setupSkippedReason,
        error: snapshot.error,
        errorCode: snapshot.errorCode,
      });
    }
  }
  reconnect(): void {
    for (const operation of this.operations.values()) {
      if (operation.settled || !operation.modern || operation.recovering) continue;
      operation.recovering = true;
      operation.stopObserving = this.deps.observe(
        operation.kind,
        operation.key,
        (snapshot) => {
          if (!snapshot) void this.submit(operation);
          else {
            // Re-subscription is authoritative even if its revision matches the last live event.
            this.receive(snapshot);
          }
        },
        (error) => this.fail(operation, error),
      );
    }
  }
  close(): void {
    for (const operation of this.operations.values())
      if (!operation.settled) this.fail(operation, new Error("Daemon client closed"));
    this.operations.clear();
  }
  private finish(operation: Operation, result: CreationResult): void {
    if (operation.settled) return;
    operation.settled = true;
    operation.stopObserving?.();
    operation.resolve(result);
    operation.observers.clear();
    this.operations.delete(JSON.stringify([operation.kind, operation.key]));
  }
  private fail(operation: Operation, error: unknown): void {
    if (operation.settled) return;
    operation.settled = true;
    operation.stopObserving?.();
    operation.reject(error instanceof Error ? error : new Error(String(error)));
    operation.observers.clear();
    this.operations.delete(JSON.stringify([operation.kind, operation.key]));
  }
  private notify(observer: Observer, snapshot: CreationSnapshot): void {
    try {
      observer(snapshot);
    } catch {
      /* Observation does not control execution. */
    }
  }
}

function relativeDirectory(cwd: string, source: string): string {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const normalized = normalize(cwd),
    root = normalize(source);
  // Parent traversal must never survive mapping into the newly created checkout.
  if ([normalized, root].some((path) => path.split("/").includes("..")))
    throw new Error("Agent directory must be inside the workspace source");
  if (normalized === root) return "";
  if (!normalized.startsWith(`${root}/`))
    throw new Error("Agent directory must be inside the workspace source");
  return normalized.slice(root.length);
}
