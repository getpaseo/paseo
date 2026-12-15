import type { Logger } from "pino";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  CreationSnapshotSchema,
  type AgentSnapshotPayload,
  type CreationSnapshot,
  type WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { writeFileAtomic } from "../atomic-file.js";
import { toWireError } from "../wire-error.js";
import { generateWorkspaceId } from "../workspace-registry-model.js";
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
  /** Check the caller before exposing a receipt or subscribing it to progress. */
  authorizeExisting?: () => void;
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
const RecordSchema = z.object({
  fingerprint: z.string(),
  snapshot: CreationSnapshotSchema,
  inFlight: z.enum(["workspace", "agent", "prompt"]).nullable(),
});
type Record = z.infer<typeof RecordSchema>;

/** Owns creation across socket lifetimes. Resource owners perform work; this module commits its milestones. */
export class CreationService {
  private admission: Promise<unknown> = Promise.resolve();
  private readonly active = new Map<string, Promise<CreationSnapshot>>();
  private readonly receiptOperations = new Map<string, Promise<void>>();
  private readonly observers = new Map<string, Set<Observer>>();
  constructor(
    private readonly directory: string,
    private readonly logger: Logger,
    private readonly validateCompleted: (
      snapshot: CreationSnapshot,
    ) => Promise<void> = async () => {},
    private readonly legacyDirectory?: string,
  ) {}

  async create(input: CreationInput, observer?: Observer): Promise<CreationSnapshot> {
    const identity = identityFor(input.kind, input.key);
    const registerObserver = observer ? () => this.observe(identity, observer) : () => undefined;
    let unsubscribe: (() => void) | undefined;
    const admitted = this.admission.then(async () => {
      await mkdir(this.directory, { recursive: true });
      const fingerprint = digest(input.request);
      let record = await this.read(identity);
      if (!record) record = await this.readLegacyAgent(input, fingerprint);
      if (record) input.authorizeExisting?.();
      if (record && record.fingerprint !== fingerprint)
        throw new Error(`${input.kind}_request_key_conflict`);
      unsubscribe = registerObserver();
      const running = this.active.get(identity);
      if (running && record) return { completion: running, snapshot: record.snapshot };
      if (record) await this.adoptSavedAgent(identity, record, input);
      if (record?.snapshot.phase === "completed") await this.validateCompleted(record.snapshot);
      if (record?.snapshot.phase === "completed" || record?.snapshot.outcomeUnknown) {
        return { completion: Promise.resolve(record.snapshot), snapshot: record.snapshot };
      }
      if (record?.inFlight) {
        await this.publish(identity, record, {
          phase: "failed",
          error: `${input.kind}_request_outcome_unknown`,
          failedStage: record.inFlight,
          outcomeUnknown: true,
        });
        return { completion: Promise.resolve(record.snapshot), snapshot: record.snapshot };
      }
      if (!record) {
        record = initialRecord(input, fingerprint);
        // Persist identity before claiming resources. A failed admission can only retry these IDs.
        await this.write(identity, record);
      }
      await this.claimResources(identity, record.snapshot, input);
      if (record.snapshot.phase === "failed") {
        await this.publish(identity, record, {
          phase: record.snapshot.workspace ? "workspace_ready" : "accepted",
          error: null,
          errorCode: undefined,
          failedStage: undefined,
          outcomeUnknown: undefined,
        });
      }
      const snapshot = record.snapshot;
      // Defer the runner until admission has installed the initiating observer.
      const completion = Promise.resolve().then(() => this.run(identity, record, input));
      this.active.set(identity, completion);
      void completion.finally(() => this.active.delete(identity)).catch(() => undefined);
      return { completion, snapshot };
    });
    this.admission = admitted.then(
      () => undefined,
      () => undefined,
    );
    try {
      const { completion, snapshot } = await admitted;
      if (observer) this.notify(observer, snapshot);
      return await completion;
    } finally {
      unsubscribe?.();
    }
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
        const record = await this.read(identity);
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
            await this.publish(identity, record, completed);
          } else {
            await this.publish(identity, record, {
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
    record: Record,
    input: CreationInput,
  ): Promise<CreationSnapshot> {
    let preparing = true;
    try {
      await input.prepare?.();
      preparing = false;
      if (input.provision && !record.snapshot.workspace) {
        record.inFlight = "workspace";
        await this.write(identity, record);
        const { workspace, setupSkippedReason } = await input.provision(
          record.snapshot.workspaceId!,
        );
        record.inFlight = null;
        await this.publish(identity, record, {
          phase: "workspace_ready",
          workspace,
          workspaceId: workspace.id,
          setupSkippedReason,
        });
      }
      if (input.hasAgent && input.createAgent && !record.snapshot.agent) {
        record.inFlight = "agent";
        await this.write(identity, record);
        const { agent, initialPromptStarted } = await input.createAgent(
          record.snapshot.agentId!,
          record.snapshot.workspace,
          async (readyAgent) => {
            record.inFlight = input.hasPrompt ? "prompt" : null;
            await this.publish(identity, record, {
              phase: "agent_ready",
              agent: readyAgent,
              workspaceId: readyAgent.workspaceId ?? record.snapshot.workspaceId,
            });
          },
        );
        record.inFlight = null;
        if (initialPromptStarted)
          await this.publish(identity, record, { phase: "prompt_started", agent });
        else record.snapshot = { ...record.snapshot, agent };
      }
      record.inFlight = null;
      await this.publish(identity, record, { phase: "completed" });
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
      await this.publish(identity, record, {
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
    record: Record,
    input: CreationInput,
  ): Promise<void> {
    const stoppedAtAgent =
      record.inFlight === "agent" ||
      (record.snapshot.outcomeUnknown === true && record.snapshot.failedStage === "agent");
    if (input.kind !== "agent" || input.hasPrompt || !stoppedAtAgent) return;
    const agent = await input.readAgent(record.snapshot.agentId!);
    if (!agent) return;
    record.inFlight = null;
    await this.publish(identity, record, {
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
  private async readLegacyAgent(input: CreationInput, fingerprint: string): Promise<Record | null> {
    if (input.kind !== "agent" || !this.legacyDirectory) return null;
    const text = await readOptional(
      join(this.legacyDirectory, `${digest(["create", input.key])}.json`),
    );
    if (text === null) return null;
    const receipt = z
      .object({
        fingerprint: z.string(),
        state: z.enum(["pending", "completed"]),
        agentId: z.string(),
      })
      .parse(JSON.parse(text));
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
    await this.write(identityFor(input.kind, input.key), record);
    return record;
  }

  private async claimResources(
    identity: string,
    snapshot: CreationSnapshot,
    input: CreationInput,
  ): Promise<void> {
    if (input.kind === "workspace" && snapshot.workspaceId)
      await this.claim(identity, "workspace", snapshot.workspaceId, input.exists);
    if (snapshot.agentId) await this.claim(identity, "agent", snapshot.agentId, input.exists);
  }

  private async claim(
    identity: string,
    kind: "workspace" | "agent",
    id: string,
    exists: CreationInput["exists"],
  ): Promise<void> {
    const file = join(this.directory, `${digest([kind, id])}.claim`);
    const owner = await readOptional(file);
    if (owner !== null) {
      if (owner !== identity) throw new Error(`${kind}_id_conflict`);
      return;
    }
    if (await exists(kind, id)) throw new Error(`${kind}_id_conflict`);
    await writeFile(file, identity, { flag: "wx", mode: 0o600 });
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
  private async publish(
    identity: string,
    record: Record,
    update: Partial<CreationSnapshot>,
  ): Promise<void> {
    record.snapshot = { ...record.snapshot, ...update, revision: record.snapshot.revision + 1 };
    await this.write(identity, record);
    for (const observer of this.observers.get(identity) ?? [])
      this.notify(observer, record.snapshot);
  }
  private write(identity: string, record: Record): Promise<void> {
    // Serialize now: the runner mutates the record after queueing this write.
    const contents = JSON.stringify(record, null, 2);
    return this.accessReceipt(identity, () =>
      writeFileAtomic(join(this.directory, `${identity}.json`), contents),
    );
  }
  private read(identity: string): Promise<Record | null> {
    return this.accessReceipt(identity, async () => {
      const text = await readOptional(join(this.directory, `${identity}.json`));
      return text === null ? null : RecordSchema.parse(JSON.parse(text));
    });
  }
  private accessReceipt<T>(identity: string, access: () => Promise<T>): Promise<T> {
    // Admission and the runner progress independently. Keep this owner from
    // holding a receipt read open while atomically replacing the same file.
    const previous = this.receiptOperations.get(identity) ?? Promise.resolve();
    const result = previous.then(access);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.receiptOperations.set(identity, settled);
    void settled.finally(() => {
      if (this.receiptOperations.get(identity) === settled) this.receiptOperations.delete(identity);
    });
    return result;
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

function hasCommittedCreation(record: Record): boolean {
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
  record: Record;
}): NonNullable<Record["inFlight"]> {
  if (record.inFlight) return record.inFlight;
  if (record.snapshot.agent) return "prompt";
  if (kind === "workspace" && !record.snapshot.workspace) return "workspace";
  return "agent";
}

function initialRecord(input: CreationInput, fingerprint: string): Record {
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
async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}
