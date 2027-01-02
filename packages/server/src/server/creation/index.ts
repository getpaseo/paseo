import type { Logger } from "pino";
import { createHash, randomUUID } from "node:crypto";
import type {
  AgentSnapshotPayload,
  CreationSnapshot,
  WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import type { DaemonDatabase } from "../database/index.js";
import type { LegacyAgentCreation } from "../message-receipts/index.js";
import { ReceiptLifecycle } from "../receipt-lifecycle.js";
import { toWireError } from "../wire-error.js";
import { generateWorkspaceId } from "../workspace-registry-model.js";
import { importLegacyCreations } from "./legacy-import.js";
import { CreationReceiptsTable, type CreationReceipt } from "./receipts-table.js";

export { creationStoreSchema } from "./receipts-table.js";

const PRUNE_BATCH_SIZE = 2000;
import { WorkspaceProvisioningError } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import { MissingCheckoutTargetError } from "../resolve-worktree-creation-intent.js";
import {
  UnknownBranchError,
  InvalidGitBranchNameError,
  BranchAlreadyCheckedOutError,
} from "../../utils/worktree.js";
import { WorktreeRequestError } from "../worktree-errors.js";

export class CreationPermissionError extends Error {
  readonly code = "permission_denied";
}

type Observer = (snapshot: CreationSnapshot) => void;
export interface CreatedAgent {
  agent: AgentSnapshotPayload;
  initialPromptStarted: boolean;
}
interface CreationRequest {
  key: string;
  request: { [key: string]: unknown };
  workspaceId?: string;
  agentId?: string;
  hasAgent: boolean;
  hasPrompt: boolean;
  exists: (kind: "workspace" | "agent", id: string) => Promise<boolean>;
  /** Side-effect-free preparation, journaled before any resource provisioning. */
  prepare?: () => Promise<void>;
  /** Check the caller before reserving IDs, exposing a receipt or subscribing to progress. */
  authorizeAdmission?: () => void;
  provision?: (
    workspaceId: string,
  ) => Promise<{ workspace: WorkspaceDescriptorPayload; setupSkippedReason?: string }>;
  createAgent?: (
    agentId: string,
    workspace: WorkspaceDescriptorPayload | undefined,
    onReady: (agent: AgentSnapshotPayload) => Promise<void>,
  ) => Promise<CreatedAgent>;
}
export type CreationInput = CreationRequest &
  (
    | { kind: "workspace" }
    | { kind: "agent"; readAgent: (id: string) => Promise<AgentSnapshotPayload | null> }
  );
export interface CreationServiceOptions {
  database: DaemonDatabase;
  /** The JSON receipts of daemons from before `paseo.db`, imported once. */
  legacyDirectory: string;
  logger: Logger;
  /** Looks up an agent created before creation had its own store. */
  findLegacyAgentCreation: (idempotencyKey: string) => Promise<LegacyAgentCreation | null>;
  validateCompleted?: (snapshot: CreationSnapshot) => Promise<void>;
}

/** What admitting a request found: an outcome already recorded, or a run to wait for. */
type Admission =
  | { kind: "settled"; snapshot: CreationSnapshot }
  | { kind: "running"; completion: Promise<CreationSnapshot> };

/** Owns creation across socket lifetimes. Resource owners perform work; this module commits its milestones. */
export class CreationService {
  private admission: Promise<unknown> = Promise.resolve();
  private readonly active = new Map<string, Promise<CreationSnapshot>>();
  private readonly observers = new Map<string, Set<Observer>>();
  private readonly table: CreationReceiptsTable;
  private readonly lifecycle: ReceiptLifecycle;
  private readonly logger: Logger;
  private readonly validateCompleted: (snapshot: CreationSnapshot) => Promise<void>;
  private readonly findLegacyAgentCreation: CreationServiceOptions["findLegacyAgentCreation"];

  constructor(options: CreationServiceOptions) {
    const { database, legacyDirectory, logger } = options;
    const table = new CreationReceiptsTable(database);
    this.table = table;
    this.logger = logger;
    this.findLegacyAgentCreation = options.findLegacyAgentCreation;
    this.validateCompleted = options.validateCompleted ?? (async () => {});
    this.lifecycle = new ReceiptLifecycle({
      meta: table,
      legacyDirectory,
      logger,
      pruneBatchSize: PRUNE_BATCH_SIZE,
      prune: (beforeMs, limit) => table.pruneExpired(beforeMs, limit),
      importLegacy: (cutoffMs, signal) =>
        importLegacyCreations({ directory: legacyDirectory, table, cutoffMs, signal, logger }),
    });
  }

  /** Imports older receipts now instead of on the first creation. */
  initialize(): Promise<void> {
    return this.lifecycle.ready();
  }

  /** Stops pruning. Call before closing the database. */
  close(): void {
    this.lifecycle.close();
  }

  async create(input: CreationInput, observer?: Observer): Promise<CreationSnapshot> {
    const identity = identityFor(input.kind, input.key);
    let unsubscribe: (() => void) | undefined;
    const admitted = this.admission.then(() =>
      this.admit(identity, input, observer, () => {
        if (observer) unsubscribe = this.observe(identity, observer);
      }),
    );
    this.admission = admitted.then(
      () => undefined,
      () => undefined,
    );
    try {
      const admission = await admitted;
      if (admission.kind === "running") return await admission.completion;
      const { snapshot } = admission;
      if (snapshot.phase === "completed") await this.validateCompleted(snapshot);
      if (observer) this.notify(observer, snapshot);
      return snapshot;
    } finally {
      unsubscribe?.();
    }
  }

  private checkAdmission(
    input: CreationInput,
    identity: string,
    fingerprint: string,
    existing: boolean,
  ): CreationSnapshot | null {
    try {
      input.authorizeAdmission?.();
    } catch (error) {
      if (existing || !(error instanceof CreationPermissionError)) throw error;
      // Remember a definite refusal without reserving either client-supplied ID.
      const refused = initialRecord(input, fingerprint);
      this.publish(identity, refused, {
        phase: "failed",
        error: error.message,
        errorCode: error.code,
        failedStage: input.kind,
        outcomeUnknown: false,
      });
      return refused.snapshot;
    }
    return null;
  }

  /** Runs one at a time, so two requests cannot claim the same resource. */
  private async admit(
    identity: string,
    input: CreationInput,
    observer: Observer | undefined,
    register: () => void,
  ): Promise<Admission> {
    await this.lifecycle.ready();
    const fingerprint = digest(input.request);
    let record =
      this.table.get(identity) ?? (await this.readLegacyAgent(identity, input, fingerprint));
    const refused = this.checkAdmission(input, identity, fingerprint, !!record);
    if (refused) return { kind: "settled", snapshot: refused };
    if (record && record.fingerprint !== fingerprint)
      throw new Error(`${input.kind}_request_key_conflict`);
    register();
    const running = this.active.get(identity);
    if (running && record) {
      if (observer) this.notify(observer, record.snapshot);
      return { kind: "running", completion: running };
    }
    if (record) await this.adoptSavedAgent(identity, record, input);
    if (record?.snapshot.phase === "completed" || record?.snapshot.outcomeUnknown) {
      return { kind: "settled", snapshot: record.snapshot };
    }
    if (record?.inFlight) {
      this.publish(identity, record, {
        phase: "failed",
        error: `${input.kind}_request_outcome_unknown`,
        failedStage: record.inFlight,
        outcomeUnknown: true,
      });
      return { kind: "settled", snapshot: record.snapshot };
    }
    record ??= initialRecord(input, fingerprint);
    await this.claimResources(identity, record, input);
    if (record.snapshot.phase === "failed") {
      this.publish(identity, record, {
        phase: record.snapshot.workspace ? "workspace_ready" : "accepted",
        error: null,
        errorCode: undefined,
        failedStage: undefined,
        outcomeUnknown: undefined,
      });
    }
    // Notify before the runner exists, so its milestones can only follow this snapshot.
    if (observer) this.notify(observer, record.snapshot);
    const admitted = record;
    const completion = Promise.resolve().then(() => this.run(identity, admitted, input));
    this.active.set(identity, completion);
    void completion.finally(() => this.active.delete(identity)).catch(() => undefined);
    return { kind: "running", completion };
  }

  async subscribe(
    kind: CreationSnapshot["kind"],
    key: string,
    observer: Observer,
  ): Promise<{ snapshot: CreationSnapshot | null; unsubscribe: () => void }> {
    const identity = identityFor(kind, key);
    const unsubscribe = this.observe(identity, observer);
    try {
      const admitted = this.admission.then(async () => {
        const running = this.active.has(identity);
        await this.lifecycle.ready();
        const record = this.table.get(identity);
        // Settle orphaned checkpoints without repeating side effects already committed.
        if (
          record &&
          !running &&
          record.snapshot.phase !== "completed" &&
          record.snapshot.phase !== "failed"
        ) {
          if (hasCommittedCreation(record)) {
            const completed: CreationSnapshot = {
              ...record.snapshot,
              phase: "completed",
              error: null,
              errorCode: undefined,
              failedStage: undefined,
              outcomeUnknown: undefined,
            };
            await this.validateCompleted(completed);
            this.publish(identity, record, completed);
          } else {
            this.publish(identity, record, {
              phase: "failed",
              failedStage: interruptedStage({ kind, record }),
              outcomeUnknown: true,
              error: `${kind}_request_outcome_unknown`,
            });
          }
        } else if (record?.snapshot.phase === "completed") {
          await this.validateCompleted(record.snapshot);
        }
        return record?.snapshot ?? null;
      });
      this.admission = admitted.then(
        () => undefined,
        () => undefined,
      );
      return { snapshot: await admitted, unsubscribe };
    } catch (error) {
      unsubscribe();
      throw error;
    }
  }

  private async run(
    identity: string,
    record: CreationReceipt,
    input: CreationInput,
  ): Promise<CreationSnapshot> {
    let preparing = true;
    try {
      await input.prepare?.();
      preparing = false;
      if (input.provision && !record.snapshot.workspace) {
        record.inFlight = "workspace";
        this.table.save(identity, record);
        const { workspace, setupSkippedReason } = await input.provision(
          record.snapshot.workspaceId!,
        );
        record.inFlight = null;
        this.publish(identity, record, {
          phase: "workspace_ready",
          workspace,
          workspaceId: workspace.id,
          setupSkippedReason,
        });
      }
      if (input.hasAgent && input.createAgent && !record.snapshot.agent) {
        record.inFlight = "agent";
        this.table.save(identity, record);
        const { agent, initialPromptStarted } = await input.createAgent(
          record.snapshot.agentId!,
          record.snapshot.workspace,
          async (readyAgent) => {
            record.inFlight = input.hasPrompt ? "prompt" : null;
            this.publish(identity, record, {
              phase: "agent_ready",
              agent: readyAgent,
              workspaceId: readyAgent.workspaceId ?? record.snapshot.workspaceId,
            });
          },
        );
        record.inFlight = null;
        if (initialPromptStarted)
          this.publish(identity, record, { phase: "prompt_started", agent });
        else record.snapshot = { ...record.snapshot, agent };
      }
      record.inFlight = null;
      this.publish(identity, record, { phase: "completed" });
    } catch (error) {
      const stage =
        record.inFlight ??
        (input.kind === "workspace" && !record.snapshot.workspace ? "workspace" : "agent");
      const resourceId =
        stage === "workspace" ? record.snapshot.workspaceId : record.snapshot.agentId;
      const { code, message } = toWireError(error);
      const rejectedBeforeProvision = isPreProvisionRejection({ error, code });
      const unknown =
        !preparing &&
        (stage === "prompt" ||
          (stage === "workspace" && !rejectedBeforeProvision) ||
          (resourceId !== null && (await input.exists(stage, resourceId))));
      // A failed provider startup with no registered resource can retry under the same ID.
      // A partially provisioned resource or an attempted prompt needs reconciliation.
      if (!unknown) record.inFlight = null;
      this.publish(identity, record, {
        phase: "failed",
        error: message,
        errorCode: code,
        failedStage: stage,
        outcomeUnknown: unknown,
      });
    }
    return record.snapshot;
  }

  /**
   * An agent saved before its creation finished is the creation's outcome when no prompt was
   * requested: nothing else was attempted, so the retry returns that agent instead of a failure.
   */
  private async adoptSavedAgent(
    identity: string,
    record: CreationReceipt,
    input: CreationInput,
  ): Promise<void> {
    const stoppedAtAgent =
      record.inFlight === "agent" ||
      (record.snapshot.outcomeUnknown === true && record.snapshot.failedStage === "agent");
    if (input.kind !== "agent" || input.hasPrompt || !stoppedAtAgent) return;
    const agent = await input.readAgent(record.snapshot.agentId!);
    if (!agent) return;
    record.inFlight = null;
    this.publish(identity, record, {
      phase: "completed",
      agent,
      workspaceId: agent.workspaceId ?? record.snapshot.workspaceId,
      error: null,
      errorCode: undefined,
      failedStage: undefined,
      outcomeUnknown: undefined,
    });
  }

  // COMPAT(agentRequestReceipts): added in v0.8.0, remove after 2027-03-11 once old creation receipts can expire.
  // Import the previous receipt format; it is never a second execution path.
  private async readLegacyAgent(
    identity: string,
    input: CreationInput,
    fingerprint: string,
  ): Promise<CreationReceipt | null> {
    if (input.kind !== "agent") return null;
    const receipt = await this.findLegacyAgentCreation(input.key);
    if (!receipt) return null;
    if (receipt.fingerprint !== digest({ type: "create_agent_request", ...input.request }))
      throw new Error("agent_request_key_conflict");
    const agent = await input.readAgent(receipt.agentId);
    if (!agent && receipt.state === "completed")
      throw new Error("Previously created agent no longer exists");
    const record = initialRecord({ ...input, agentId: receipt.agentId }, fingerprint);
    record.snapshot = {
      ...record.snapshot,
      phase: agent ? "completed" : "failed",
      agent: agent ?? undefined,
      workspaceId: agent?.workspaceId ?? record.snapshot.workspaceId,
      error: agent ? null : "agent_request_outcome_unknown",
      ...(agent ? {} : { failedStage: "agent", outcomeUnknown: true }),
    };
    this.table.save(identity, record);
    return record;
  }

  /** Stores the receipt and claims the IDs it names, all or nothing. */
  private async claimResources(
    identity: string,
    record: CreationReceipt,
    input: CreationInput,
  ): Promise<void> {
    const { workspaceId, agentId } = record.snapshot;
    const resources: ["workspace" | "agent", string][] = [];
    if (input.kind === "workspace" && workspaceId) resources.push(["workspace", workspaceId]);
    if (agentId) resources.push(["agent", agentId]);
    const unclaimed: string[] = [];
    for (const [kind, id] of resources) {
      const claimHash = digest([kind, id]);
      const owner = this.table.claimOwner(claimHash);
      if (owner === identity) continue;
      // A live resource stays protected after the receipt that claimed it was pruned.
      if (owner !== null || (await input.exists(kind, id))) throw new Error(`${kind}_id_conflict`);
      unclaimed.push(claimHash);
    }
    this.table.save(identity, record, unclaimed);
  }
  private observe(identity: string, observer: Observer): () => void {
    const observers = this.observers.get(identity) ?? new Set<Observer>();
    observers.add(observer);
    this.observers.set(identity, observers);
    return () => {
      observers.delete(observer);
      if (!observers.size) this.observers.delete(identity);
    };
  }
  private notify(observer: Observer, snapshot: CreationSnapshot): void {
    try {
      observer(snapshot);
    } catch (err) {
      this.logger.warn(
        {
          err,
          kind: snapshot.kind,
          idempotencyKey: snapshot.idempotencyKey,
          phase: snapshot.phase,
        },
        "Creation observer failed",
      );
    }
  }
  private publish(
    identity: string,
    record: CreationReceipt,
    update: Partial<CreationSnapshot>,
  ): void {
    record.snapshot = { ...record.snapshot, ...update, revision: record.snapshot.revision + 1 };
    this.table.save(identity, record);
    for (const observer of this.observers.get(identity) ?? [])
      this.notify(observer, record.snapshot);
  }
}
function isPreProvisionRejection({ error, code }: { error: unknown; code: string }): boolean {
  const cause = error instanceof WorktreeRequestError ? (error.cause ?? error) : error;
  return (
    code === "directory_not_found" ||
    code === "source_required" ||
    error instanceof WorkspaceProvisioningError ||
    error instanceof CreationPermissionError ||
    cause instanceof UnknownBranchError ||
    cause instanceof InvalidGitBranchNameError ||
    cause instanceof BranchAlreadyCheckedOutError ||
    cause instanceof MissingCheckoutTargetError ||
    (cause instanceof WorktreeRequestError &&
      [
        "unknown_branch",
        "invalid_branch_name",
        "branch_already_checked_out",
        "missing_checkout_target",
      ].includes(code))
  );
}

function hasCommittedCreation(record: CreationReceipt): boolean {
  if (record.inFlight !== null) return false;
  const snapshot = record.snapshot;
  if (snapshot.phase === "prompt_started" || snapshot.phase === "agent_ready")
    return snapshot.agent !== undefined;
  return (
    snapshot.phase === "workspace_ready" &&
    snapshot.workspace !== undefined &&
    snapshot.agentId === null
  );
}

function interruptedStage({
  kind,
  record,
}: {
  kind: CreationSnapshot["kind"];
  record: CreationReceipt;
}): NonNullable<CreationReceipt["inFlight"]> {
  if (record.inFlight) return record.inFlight;
  if (record.snapshot.agent) return "prompt";
  if (kind === "workspace" && !record.snapshot.workspace) return "workspace";
  return "agent";
}

function initialRecord(input: CreationInput, fingerprint: string): CreationReceipt {
  return {
    fingerprint,
    inFlight: null,
    snapshot: {
      kind: input.kind,
      idempotencyKey: input.key,
      revision: 0,
      phase: "accepted",
      error: null,
      workspaceId: input.workspaceId ?? (input.kind === "workspace" ? generateWorkspaceId() : null),
      agentId: input.hasAgent ? (input.agentId ?? randomUUID()) : null,
    },
  };
}
function identityFor(kind: string, key: string): string {
  return digest([kind, key]);
}
function digest(input: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(input, (_key, value: unknown) => {
        if (value && typeof value === "object" && !Array.isArray(value))
          return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
        return value;
      }),
    )
    .digest("hex");
}
