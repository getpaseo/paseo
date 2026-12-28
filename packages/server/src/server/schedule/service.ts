import { formatSystemNotificationPrompt } from "../agent/agent-messages/index.js";
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { SCHEDULE_PLUGIN_ACCOUNT, type DaemonCaller } from "../authorization/index.js";
import { ForegroundPromptStart } from "../agent/agent-run-state.js";
import type { AgentManager, ManagedAgent } from "../agent/agent-manager.js";
import type { AgentSessionConfig } from "../agent/agent-sdk-types.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { curateAgentActivity } from "../agent/activity-curator.js";
import { ensureAgentLoaded, type AgentLoaderManager } from "../agent/agent-loading.js";
import {
  startAgentRun,
  takeOverOnceAccepted,
  type AgentRunController,
} from "../agent/agent-prompt.js";
import { resolveCreateAgentTitles } from "../agent/create-agent-title.js";
import {
  type BoundCreateAgentCommand,
  formatProviderModel,
  resolveProviderModel,
} from "../agent/create-agent/create.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../worktree-session.js";
import { canonicalize, InvalidScheduleIdError, ScheduleStore } from "./store.js";

export { InvalidScheduleIdError };
import { computeNextRunAt, validateScheduleCadence } from "./cron.js";
import { foldFeatureValues } from "../agent/option-controls.js";
import type {
  CreateScheduleInput,
  ScheduleExecutionResult,
  ScheduleRun,
  ScheduleSummary,
  ScheduleTarget,
  StoredSchedule,
  UpdateScheduleInput,
  UpdateScheduleNewAgentConfig,
} from "@getpaseo/protocol/schedule/types";
import type { FirstAgentContext } from "@getpaseo/protocol/messages";

type NewAgentConfig = Extract<ScheduleTarget, { type: "new-agent" }>["config"];
type RetainedSession = NonNullable<StoredSchedule["retainedSession"]>;
interface RetainedRunTarget {
  workspace: PersistedWorkspaceRecord;
  agentId: string | null;
  runtimeKey?: string;
}

function settingsKey(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex");
}

function effectiveAgentSettingsKey(agent: ManagedAgent): string {
  // Pi can resume on a fallback while the manager still holds the requested alias.
  // Only use a provider identity available synchronously from the first dispatch.
  const resolvedModel = agent.session?.getResolvedModelId?.();
  if (resolvedModel === null) throw new Error("Schedule-owned agent model is unavailable");
  return settingsKey({
    provider: agent.provider,
    cwd: agent.cwd,
    mode: agent.currentModeId ?? agent.runtimeInfo?.modeId ?? agent.config.modeId ?? null,
    // Provider discovery can update runtimeInfo.model during a turn without changing the selection.
    model: agent.config.model ?? null,
    resolvedModel,
    thinking: agent.runtimeInfo?.thinkingOptionId ?? agent.config.thinkingOptionId ?? null,
    options: agent.effectiveOptions ?? agent.config.providerOptions ?? {},
    toolPolicy: agent.config.toolPolicy ?? null,
  });
}

function retainsWorkspace(config: NewAgentConfig): boolean {
  return config.sessionPolicy === "shared-workspace" || config.sessionPolicy === "shared-agent";
}

const SCHEDULE_TICK_INTERVAL_MS = 1000;

// A run failed because its target no longer exists: the agent was deleted or
// archived, or a new-agent cwd was removed. These are permanent, so the schedule
// is completed instead of retried until it burns down to its expiry.
export class ScheduleTargetGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleTargetGoneError";
  }
}

export class ScheduleNotFoundError extends Error {
  constructor(id: string) {
    super(`Schedule not found: ${id}`);
    this.name = "ScheduleNotFoundError";
  }
}

export class ScheduleStateConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleStateConflictError";
  }
}

function advanceNextRunAtPast(
  cadence: StoredSchedule["cadence"],
  nextRunAt: Date,
  now: Date,
): Date {
  let next = nextRunAt;
  while (next.getTime() <= now.getTime()) {
    next = computeNextRunAt(cadence, next);
  }
  return next;
}

function nextRunAfterSlot(
  schedule: StoredSchedule,
  scheduledFor: string | undefined,
  now: Date,
): string | null {
  // A final slot has no successor until its run limit is raised or cleared.
  let next: Date;
  if (schedule.nextRunAt) {
    next = new Date(schedule.nextRunAt);
  } else if (scheduledFor) {
    next = computeNextRunAt(schedule.cadence, new Date(scheduledFor));
  } else {
    return null;
  }
  return advanceNextRunAtPast(schedule.cadence, next, now).toISOString();
}

function trimOptionalName(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildScheduleFireBody(schedule: StoredSchedule, runId: string): string {
  const heading = schedule.name
    ? `Schedule "${schedule.name}" fired (id=${schedule.id}, run=${runId}).`
    : `Schedule fired (id=${schedule.id}, run=${runId}).`;
  return `${heading}\n${schedule.prompt}`;
}

function normalizePrompt(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed) {
    throw new Error("Schedule prompt is required");
  }
  return trimmed;
}

function applyNewAgentConfig(
  target: Extract<ScheduleTarget, { type: "new-agent" }>,
  patch: UpdateScheduleNewAgentConfig,
): Extract<ScheduleTarget, { type: "new-agent" }> {
  const config = { ...target.config };
  if (patch.provider !== undefined) {
    const trimmed = patch.provider.trim();
    if (!trimmed) {
      throw new Error("provider cannot be empty");
    }
    config.provider = trimmed;
  }
  if (patch.cwd !== undefined) {
    const trimmed = patch.cwd.trim();
    if (!trimmed) {
      throw new Error("cwd cannot be empty");
    }
    config.cwd = trimmed;
  }
  if (patch.model !== undefined) {
    const trimmed = patch.model?.trim();
    if (trimmed) {
      config.model = trimmed;
    } else {
      delete config.model;
    }
  }
  if (patch.modeId !== undefined) {
    const trimmed = patch.modeId?.trim();
    if (trimmed) {
      config.modeId = trimmed;
    } else {
      delete config.modeId;
    }
  }
  if (patch.thinkingOptionId !== undefined) {
    const trimmed = patch.thinkingOptionId?.trim();
    if (trimmed) {
      config.thinkingOptionId = trimmed;
    } else {
      delete config.thinkingOptionId;
    }
  }
  if (patch.sessionPolicy !== undefined) {
    config.sessionPolicy = patch.sessionPolicy;
  }
  if (patch.archiveOnFinish !== undefined) {
    config.archiveOnFinish = patch.archiveOnFinish;
  }
  if (patch.isolation !== undefined) {
    config.isolation = patch.isolation;
  }
  return { ...target, config };
}

function normalizeMaxRuns(value: number | null | undefined): number | null {
  if (value == null) {
    return null;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("maxRuns must be a positive integer");
  }
  return value;
}

function countCompletedRuns(schedule: StoredSchedule): number {
  return schedule.runs.filter((run) => run.status !== "running").length;
}

function shouldArchiveScheduleRunWorkspace(input: {
  agentId: string | null;
  archiveOnFinish?: boolean;
}): boolean {
  return input.agentId === null || (input.archiveOnFinish ?? true);
}

function shouldCompleteSchedule(schedule: StoredSchedule, now: Date): boolean {
  if (schedule.expiresAt && new Date(schedule.expiresAt).getTime() <= now.getTime()) {
    return true;
  }
  if (schedule.maxRuns == null) {
    return false;
  }
  return countCompletedRuns(schedule) >= schedule.maxRuns;
}

function requireSchedule(schedule: StoredSchedule | null, id: string): StoredSchedule {
  if (!schedule) {
    throw new ScheduleNotFoundError(id);
  }
  return schedule;
}

function completeSchedule(schedule: StoredSchedule, now: Date): StoredSchedule {
  return {
    ...schedule,
    status: "completed",
    nextRunAt: null,
    pausedAt: null,
    updatedAt: now.toISOString(),
  };
}

function mergeScheduleCadenceTimezone(
  current: StoredSchedule["cadence"],
  next: StoredSchedule["cadence"],
): StoredSchedule["cadence"] {
  if (
    current.type === "cron" &&
    next.type === "cron" &&
    next.timezone === undefined &&
    current.timezone !== undefined
  ) {
    return {
      ...next,
      timezone: current.timezone,
    };
  }
  return next;
}

// Older clients omit lifecycle options when refreshing an existing schedule.
function mergeLifecycleOptions(current: ScheduleTarget, next: ScheduleTarget): ScheduleTarget {
  if (current.type !== "new-agent" || next.type !== "new-agent") return next;
  return {
    ...next,
    config: {
      ...next.config,
      archiveOnFinish: next.config.archiveOnFinish ?? current.config.archiveOnFinish,
      sessionPolicy: next.config.sessionPolicy ?? current.config.sessionPolicy,
    },
  };
}

function buildRunOutput(params: {
  output: string | null;
  timelineText: string;
  finalText: string;
}): string | null {
  if (params.output && params.output.trim().length > 0) {
    return params.output;
  }
  if (params.finalText.trim().length > 0) {
    return params.finalText.trim();
  }
  if (params.timelineText.trim().length > 0) {
    return params.timelineText.trim();
  }
  return null;
}

type ScheduleAgentManager = Pick<
  AgentRunController,
  | "getAgent"
  | "reloadAgentSession"
  | "reloadStalePluginSession"
  | "tryRunOutOfBand"
  | "hasInFlightRun"
  | "replaceAgentRun"
  | "steerOrReplaceActiveTurn"
  | "streamAgent"
> &
  AgentLoaderManager &
  Pick<
    AgentManager,
    | "runAgent"
    | "waitForAgentEvent"
    | "setDaemonBackgroundWork"
    | "removeDaemonBackgroundWork"
    | "hasPendingPermissions"
    | "closeAgent"
    | "supersedePendingResume"
  >;

interface ScheduleWorkspaceCreateInput {
  cwd: string;
  firstAgentContext: FirstAgentContext;
  caller?: DaemonCaller;
}

import type { Logger } from "pino";

function defaultScheduleCaller(scheduleId: string): DaemonCaller {
  return { account: SCHEDULE_PLUGIN_ACCOUNT, origin: { scheduleId } };
}
export interface ScheduleServiceOptions {
  paseoHome: string;
  logger: Logger;
  agentManager: ScheduleAgentManager;
  agentStorage: AgentStorage;
  createAgent: BoundCreateAgentCommand;
  createDirectoryWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<PersistedWorkspaceRecord>;
  createPaseoWorktreeWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<CreatePaseoWorktreeWorkflowResult>;
  getWorkspace?: (workspaceId: string) => Promise<PersistedWorkspaceRecord | null>;
  archiveWorkspace: (workspaceId: string) => Promise<void>;
  now?: () => Date;
  runner?: (schedule: StoredSchedule, runId: string) => Promise<ScheduleExecutionResult>;
}

function createDispatchReadiness() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

export class ScheduleService {
  private readonly store: ScheduleStore;
  private readonly logger: Logger;
  private readonly agentManager: ScheduleAgentManager;
  private readonly agentStorage: AgentStorage;
  private readonly createAgent: BoundCreateAgentCommand;
  private readonly createDirectoryWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<PersistedWorkspaceRecord>;
  private readonly createPaseoWorktreeWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<CreatePaseoWorktreeWorkflowResult>;
  private readonly getWorkspace: ScheduleServiceOptions["getWorkspace"];
  private readonly archiveWorkspace: (workspaceId: string) => Promise<void>;
  private readonly now: () => Date;
  private readonly runner: (
    schedule: StoredSchedule,
    runId: string,
  ) => Promise<ScheduleExecutionResult>;
  private readonly runningScheduleIds = new Set<string>();
  private readonly heartbeatStops = new Map<string, () => Promise<void>>();
  private readonly liveHeartbeatListeners = new Set<() => void>();
  private recovering = false;
  private recovery: Promise<void> | null = null;
  private dispatchReady: ReturnType<typeof createDispatchReadiness> | null =
    createDispatchReadiness();
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ScheduleServiceOptions) {
    this.logger = options.logger.child({ module: "schedule-service" });
    this.agentManager = options.agentManager;
    this.store = new ScheduleStore(
      join(options.paseoHome, "schedules"),
      this.logger,
      (schedule, change) => this.handleStoreChange(schedule, change),
    );
    this.agentStorage = options.agentStorage;
    this.createAgent = options.createAgent;
    this.createDirectoryWorkspace = options.createDirectoryWorkspace;
    this.createPaseoWorktreeWorkspace = options.createPaseoWorktreeWorkspace;
    this.getWorkspace = options.getWorkspace;
    this.archiveWorkspace = options.archiveWorkspace;
    this.now = options.now ?? (() => new Date());
    this.runner = options.runner ?? ((schedule, runId) => this.executeSchedule(schedule, runId));
  }

  recover(): Promise<void> {
    const ready = (this.dispatchReady ??= createDispatchReadiness());
    return (this.recovery ??= this.recoverSchedules().catch((error) => {
      if (this.dispatchReady === ready) {
        this.recovery = null;
        this.dispatchReady = null;
        ready.resolve();
      }
      throw error;
    }));
  }

  private async recoverSchedules(): Promise<void> {
    this.recovering = true;
    try {
      await this.recoverInterruptedRuns();
      await this.sweepOrphanedSchedules();
    } finally {
      this.recovering = false;
    }
    for (const schedule of await this.store.list()) {
      this.syncHeartbeat(schedule, "write");
    }
  }

  async start(): Promise<void> {
    const recovery = this.recover();
    await recovery;
    if (this.tickTimer || this.recovery !== recovery) {
      return;
    }
    const timer = setInterval(() => {
      void this.tick().catch((error) => {
        this.logger.error({ err: error }, "Failed to process schedule tick");
      });
    }, SCHEDULE_TICK_INTERVAL_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.tickTimer = timer;
    this.dispatchReady?.resolve();
  }

  async stop(): Promise<void> {
    this.recovery = null;
    this.dispatchReady?.resolve();
    this.dispatchReady = null;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  async create(input: CreateScheduleInput): Promise<StoredSchedule> {
    const prompt = normalizePrompt(input.prompt);
    validateScheduleCadence(input.cadence);
    return this.createScheduleRecord(input, {
      name: trimOptionalName(input.name),
      prompt,
      target: input.target,
    });
  }

  private async createScheduleRecord(
    input: CreateScheduleInput,
    fields: { name: string | null; prompt: string; target: ScheduleTarget },
  ): Promise<StoredSchedule> {
    return this.store.create(this.buildScheduleRecord(input, fields));
  }

  private buildScheduleRecord(
    input: CreateScheduleInput,
    fields: { name: string | null; prompt: string; target: ScheduleTarget },
  ): Omit<StoredSchedule, "id"> {
    const now = this.now();
    const runOnCreate = input.runOnCreate ?? input.cadence.type === "every";
    const nextRunAt = runOnCreate ? now : computeNextRunAt(input.cadence, now);
    return {
      name: fields.name,
      prompt: fields.prompt,
      cadence: input.cadence,
      target: fields.target,
      status: "active",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      nextRunAt: nextRunAt.toISOString(),
      lastRunAt: null,
      pausedAt: null,
      expiresAt: input.expiresAt ?? null,
      maxRuns: normalizeMaxRuns(input.maxRuns),
      runs: [],
    };
  }

  // Idempotent create for the MCP write path: repeating a create with the same
  // name and target (e.g. babysit-pr re-registering its heartbeat) refreshes the
  // existing non-completed schedule in place instead of minting a duplicate.
  async createOrReplace(input: CreateScheduleInput): Promise<StoredSchedule> {
    const name = trimOptionalName(input.name);
    const prompt = normalizePrompt(input.prompt);
    validateScheduleCadence(input.cadence);
    if (name === null) {
      return this.createScheduleRecord(input, { name, prompt, target: input.target });
    }

    const inputTarget = input.target;
    return this.store.upsertByNameAndTarget(name, inputTarget, {
      create: async () => {
        return this.buildScheduleRecord(input, { name, prompt, target: inputTarget });
      },
      update: async (current) => {
        const now = this.now();
        const cadence = mergeScheduleCadenceTimezone(current.cadence, input.cadence);
        const runOnCreate = input.runOnCreate ?? cadence.type === "every";
        const nextRunAt = runOnCreate ? now : computeNextRunAt(cadence, now);
        return {
          ...current,
          name,
          prompt,
          cadence,
          target: mergeLifecycleOptions(current.target, inputTarget),
          status: "active",
          pausedAt: null,
          nextRunAt: nextRunAt.toISOString(),
          expiresAt: input.expiresAt ?? null,
          maxRuns: normalizeMaxRuns(input.maxRuns),
          updatedAt: now.toISOString(),
        };
      },
    });
  }

  async list(): Promise<StoredSchedule[]> {
    return this.store.list();
  }

  async isWorkspaceRetained(workspaceId: string): Promise<boolean> {
    return (await this.store.list()).some(
      (schedule) =>
        schedule.status !== "completed" &&
        schedule.target.type === "new-agent" &&
        (retainsWorkspace(schedule.target.config) || this.runningScheduleIds.has(schedule.id)) &&
        schedule.retainedSession?.workspaceId === workspaceId,
    );
  }

  async listLiveAgentHeartbeats(): Promise<ScheduleSummary[]> {
    return this.store.listLiveAgentHeartbeats();
  }

  /** Fires whenever an agent-targeted schedule is written or deleted (never for `new-agent` schedules). */
  onLiveHeartbeatsChanged(listener: () => void): () => void {
    this.liveHeartbeatListeners.add(listener);
    return () => {
      this.liveHeartbeatListeners.delete(listener);
    };
  }

  private handleStoreChange(schedule: StoredSchedule, change: "write" | "delete"): void {
    this.syncHeartbeat(schedule, change);
    if (schedule.target.type !== "agent") return;
    for (const listener of Array.from(this.liveHeartbeatListeners)) {
      listener();
    }
  }

  async inspect(id: string): Promise<StoredSchedule> {
    const schedule = await this.store.get(id);
    return requireSchedule(schedule, id);
  }

  async logs(id: string): Promise<ScheduleRun[]> {
    const schedule = await this.inspect(id);
    return [...schedule.runs].sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  }

  async pause(id: string): Promise<StoredSchedule> {
    const paused = await this.store.update(id, (schedule) => {
      if (schedule.status === "completed") {
        throw new ScheduleStateConflictError(`Schedule ${id} is already completed`);
      }
      if (schedule.status === "paused") {
        return schedule;
      }
      const now = this.now();
      return {
        ...schedule,
        status: "paused" as const,
        nextRunAt: null,
        pausedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
    });
    return requireSchedule(paused, id);
  }

  async resume(id: string): Promise<StoredSchedule> {
    const resumed = await this.store.update(id, (schedule) => {
      if (schedule.status === "completed") {
        throw new ScheduleStateConflictError(`Schedule ${id} is already completed`);
      }
      if (schedule.status === "active") {
        return schedule;
      }
      const now = this.now();
      return {
        ...schedule,
        status: "active" as const,
        pausedAt: null,
        nextRunAt: computeNextRunAt(schedule.cadence, now).toISOString(),
        updatedAt: now.toISOString(),
      };
    });
    return requireSchedule(resumed, id);
  }

  async update(input: UpdateScheduleInput): Promise<StoredSchedule> {
    const next = await this.store.update(input.id, async (schedule) => {
      const now = this.now();
      let updated: StoredSchedule = schedule;

      if (input.prompt !== undefined) {
        updated = { ...updated, prompt: normalizePrompt(input.prompt) };
      }

      if (input.name !== undefined) {
        updated = { ...updated, name: trimOptionalName(input.name) };
      }

      if (input.cadence !== undefined) {
        const cadence = mergeScheduleCadenceTimezone(updated.cadence, input.cadence);
        validateScheduleCadence(cadence);
        const nextRunAt =
          updated.status === "active" ? computeNextRunAt(cadence, now).toISOString() : null;
        updated = { ...updated, cadence, nextRunAt };
      }

      if (input.newAgentConfig !== undefined) {
        if (updated.target.type !== "new-agent") {
          throw new Error("new-agent config updates are only valid for new-agent target schedules");
        }
        const patchedTarget = applyNewAgentConfig(updated.target, input.newAgentConfig);
        if (input.newAgentConfig.sessionPolicy === "fresh" && updated.retainedSession) {
          this.assertRetainedSessionCanDetach(updated);
          updated = { ...updated, retainedSession: undefined };
        }
        updated = {
          ...updated,
          target: patchedTarget,
        };
      }

      if (input.maxRuns !== undefined) {
        updated = { ...updated, maxRuns: normalizeMaxRuns(input.maxRuns) };
      }

      if (input.expiresAt !== undefined) {
        updated = { ...updated, expiresAt: input.expiresAt };
      }

      return { ...updated, updatedAt: now.toISOString() };
    });
    return requireSchedule(next, input.id);
  }

  async delete(id: string): Promise<void> {
    await this.store.delete(id);
  }

  private syncHeartbeat(schedule: StoredSchedule, change: "write" | "delete"): void {
    if (schedule.target.type !== "agent") {
      return;
    }
    const { agentId } = schedule.target;
    const { id, name, createdAt } = schedule;
    if (change === "delete" || schedule.status !== "active") {
      this.heartbeatStops.delete(id);
      this.agentManager.removeDaemonBackgroundWork({ agentId, namespace: "heartbeat", id });
      return;
    }
    if (this.recovering) {
      return;
    }
    let stop = this.heartbeatStops.get(id);
    if (!stop) {
      const stopHeartbeat = () =>
        this.store.delete(id, (current) => {
          // A queued Stop can reach the store after a pause and resume replaced its row.
          if (
            current?.status !== "active" ||
            current.target.type !== "agent" ||
            current.target.agentId !== agentId ||
            this.heartbeatStops.get(id) !== stopHeartbeat
          ) {
            throw new ScheduleStateConflictError("Background work is no longer available to stop");
          }
        });
      this.heartbeatStops.set(id, stopHeartbeat);
      stop = stopHeartbeat;
    }
    this.agentManager.setDaemonBackgroundWork({
      agentId,
      namespace: "heartbeat",
      id,
      kind: "heartbeat",
      countsAsRunning: false,
      description: name,
      startedAt: createdAt,
      stop,
    });
  }

  async completeForAgent(agentId: string): Promise<number> {
    const now = this.now();
    const schedules = await this.store.list();
    const matches = schedules.filter(
      (schedule) =>
        schedule.target.type === "agent" &&
        schedule.target.agentId === agentId &&
        schedule.status !== "completed",
    );
    const results = await Promise.allSettled(
      matches.map((schedule) => this.completeScheduleForAgent(schedule.id, agentId, now)),
    );
    let completed = 0;
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled" && result.value) {
        completed += 1;
      } else if (result.status === "rejected") {
        this.logger.warn(
          {
            err: result.reason,
            scheduleId: matches[index].id,
            agentId,
          },
          "Failed to complete schedule for archived agent; continuing",
        );
      }
    }
    return completed;
  }

  private async completeScheduleForAgent(
    scheduleId: string,
    agentId: string,
    now: Date,
  ): Promise<boolean> {
    let completed = false;
    const updated = await this.store.update(scheduleId, (schedule) => {
      if (
        schedule.target.type !== "agent" ||
        schedule.target.agentId !== agentId ||
        schedule.status === "completed"
      ) {
        return schedule;
      }
      completed = true;
      return completeSchedule(schedule, now);
    });
    requireSchedule(updated, scheduleId);
    return completed;
  }

  async runOnce(id: string): Promise<StoredSchedule> {
    const ready = this.dispatchReady;
    await ready?.promise;
    if (!this.tickTimer || this.dispatchReady !== ready) {
      throw new Error("Schedule service stopped before dispatch");
    }
    const schedule = await this.inspect(id);
    if (schedule.status === "completed") {
      throw new ScheduleStateConflictError(`Schedule ${id} is already completed`);
    }
    if (this.runningScheduleIds.has(id)) {
      throw new ScheduleStateConflictError(`Schedule ${id} is already running`);
    }
    await this.runSchedule(schedule, this.now(), { manual: true });
    return this.inspect(id);
  }

  async tick(): Promise<void> {
    const now = this.now();
    const schedules = await this.store.listActive();
    for (const schedule of schedules) {
      if (schedule.status !== "active" || !schedule.nextRunAt) {
        continue;
      }
      if (this.runningScheduleIds.has(schedule.id)) {
        continue;
      }
      if (shouldCompleteSchedule(schedule, now)) {
        await this.completeScheduleIfDue(schedule.id, now);
        continue;
      }
      if (new Date(schedule.nextRunAt).getTime() > now.getTime()) {
        continue;
      }
      await this.runSchedule(schedule, now);
    }
  }

  private async completeScheduleIfDue(scheduleId: string, now: Date): Promise<void> {
    await this.store.update(scheduleId, (schedule) => {
      if (
        schedule.status !== "active" ||
        !schedule.nextRunAt ||
        !shouldCompleteSchedule(schedule, now)
      ) {
        return schedule;
      }
      return completeSchedule(schedule, now);
    });
  }

  private async recoverInterruptedRuns(): Promise<void> {
    const schedules = await this.store.list();
    const now = this.now();
    await Promise.all(
      schedules.map((schedule) => this.recoverInterruptedSchedule(schedule.id, now)),
    );
  }

  private async recoverInterruptedSchedule(scheduleId: string, now: Date): Promise<void> {
    const interruptedWorkspaces: Array<{
      workspaceId: string;
      agentId: string | null;
      runId: string;
    }> = [];
    await this.store.update(scheduleId, (current) => {
      let updated = { ...current };
      let dirty = false;

      const runningIndex = updated.runs.findIndex((run) => run.status === "running");
      if (runningIndex !== -1) {
        const runs = [...updated.runs];
        const runningRun = runs[runningIndex];
        if (
          updated.target.type === "new-agent" &&
          runningRun.workspaceId &&
          runningRun.workspaceId !== updated.retainedSession?.workspaceId &&
          shouldArchiveScheduleRunWorkspace({
            agentId: runningRun.agentId,
            archiveOnFinish: updated.target.config.archiveOnFinish,
          })
        ) {
          interruptedWorkspaces.push({
            workspaceId: runningRun.workspaceId,
            agentId: runningRun.agentId,
            runId: runningRun.id,
          });
        }
        runs[runningIndex] = {
          ...runningRun,
          status: "failed",
          endedAt: now.toISOString(),
          error: "Daemon restarted before the scheduled run completed",
        };
        updated = { ...updated, runs };
        dirty = true;
      }

      if (
        (updated.status === "active" || runningIndex !== -1) &&
        shouldCompleteSchedule(updated, now)
      ) {
        return completeSchedule(updated, now);
      }

      if (updated.status === "active") {
        const nextRunAt = nextRunAfterSlot(updated, updated.runs.at(-1)?.scheduledFor, now);
        if (nextRunAt && nextRunAt !== updated.nextRunAt) {
          updated.nextRunAt = nextRunAt;
          dirty = true;
        }
      }

      if (dirty) {
        return { ...updated, updatedAt: now.toISOString() };
      }
      return current;
    });
    const interruptedWorkspace = interruptedWorkspaces[0];
    if (!interruptedWorkspace) {
      return;
    }
    try {
      await this.archiveWorkspace(interruptedWorkspace.workspaceId);
    } catch (error) {
      this.logger.warn(
        {
          err: error,
          agentId: interruptedWorkspace.agentId,
          workspaceId: interruptedWorkspace.workspaceId,
          scheduleId,
          runId: interruptedWorkspace.runId,
        },
        "Failed to archive interrupted scheduled workspace after daemon restart",
      );
    }
  }

  // Orphaned agent-target schedules (agent deleted while the daemon was down, or
  // archived before completeForAgent existed) can never fire successfully. Complete
  // them on startup so they stop ticking and surface as ended in the UI.
  private async sweepOrphanedSchedules(): Promise<void> {
    const now = this.now();
    const schedules = await this.store.list();
    await Promise.all(schedules.map((schedule) => this.sweepOrphanedSchedule(schedule.id, now)));
  }

  private async sweepOrphanedSchedule(scheduleId: string, now: Date): Promise<void> {
    await this.store.update(scheduleId, async (schedule) => {
      if (schedule.target.type !== "agent" || schedule.status === "completed") {
        return schedule;
      }
      const record = await this.agentStorage.get(schedule.target.agentId);
      if (record && !record.archivedAt) {
        return schedule;
      }
      return completeSchedule(schedule, now);
    });
  }

  private async runSchedule(
    schedule: StoredSchedule,
    now: Date,
    options?: { manual?: boolean },
  ): Promise<void> {
    const manual = options?.manual === true;
    // Reserve before store I/O; persisted history cannot prove a run is still alive.
    if (this.runningScheduleIds.has(schedule.id)) {
      if (manual)
        throw new ScheduleStateConflictError(`Schedule ${schedule.id} is already running`);
      return;
    }
    this.runningScheduleIds.add(schedule.id);
    try {
      let runId: string;
      let scheduleWithRun: StoredSchedule;
      if (manual) {
        runId = randomUUID();
        const runningRun: ScheduleRun = {
          id: runId,
          scheduledFor: now.toISOString(),
          startedAt: now.toISOString(),
          endedAt: null,
          status: "running",
          agentId: null,
          output: null,
          error: null,
        };
        scheduleWithRun = await this.appendRunningRun(schedule.id, runningRun);
      } else {
        const claimed = await this.claimDueRun(schedule.id, now);
        if (!claimed) {
          return;
        }
        ({ schedule: scheduleWithRun, runId } = claimed);
      }

      try {
        const result = await this.runner(scheduleWithRun, runId);
        await this.finishRun({
          scheduleId: schedule.id,
          runId,
          status: "succeeded",
          agentId: result.agentId,
          output: result.output,
          error: null,
          targetGone: false,
          manual,
        });
      } catch (error) {
        await this.finishRun({
          scheduleId: schedule.id,
          runId,
          status: "failed",
          agentId: null,
          output: null,
          error: error instanceof Error ? error.message : String(error),
          targetGone: error instanceof ScheduleTargetGoneError,
          manual,
        });
      }
    } finally {
      this.runningScheduleIds.delete(schedule.id);
    }
  }

  private async claimDueRun(
    scheduleId: string,
    now: Date,
  ): Promise<{ schedule: StoredSchedule; runId: string } | null> {
    let claimed: { schedule: StoredSchedule; runId: string } | null = null;
    await this.store.update(scheduleId, (schedule) => {
      if (
        schedule.status !== "active" ||
        !schedule.nextRunAt ||
        shouldCompleteSchedule(schedule, now) ||
        new Date(schedule.nextRunAt).getTime() > now.getTime()
      ) {
        return schedule;
      }

      const scheduledFor = schedule.nextRunAt;
      const isFinalRun =
        schedule.maxRuns !== null && countCompletedRuns(schedule) + 1 >= schedule.maxRuns;
      const nextRunAt = isFinalRun
        ? null
        : advanceNextRunAtPast(
            schedule.cadence,
            computeNextRunAt(schedule.cadence, new Date(scheduledFor)),
            now,
          ).toISOString();

      // Claim the due slot and advance its cursor in the same serialized update.
      // A tick can hold a stale list while another tick finishes this schedule.
      const runId = randomUUID();
      const runningRun: ScheduleRun = {
        id: runId,
        scheduledFor,
        startedAt: now.toISOString(),
        endedAt: null,
        status: "running",
        agentId: null,
        output: null,
        error: null,
      };
      const updated: StoredSchedule = {
        ...schedule,
        nextRunAt,
        updatedAt: now.toISOString(),
        runs: [...schedule.runs, runningRun],
      };
      claimed = { schedule: updated, runId };
      return updated;
    });
    return claimed;
  }

  private async appendRunningRun(
    scheduleId: string,
    runningRun: ScheduleRun,
  ): Promise<StoredSchedule> {
    const updated = await this.store.update(scheduleId, (schedule) => ({
      ...schedule,
      updatedAt: runningRun.startedAt,
      runs: [...schedule.runs, runningRun],
    }));
    return requireSchedule(updated, scheduleId);
  }

  private async finishRun(params: {
    scheduleId: string;
    runId: string;
    status: "succeeded" | "failed";
    agentId: string | null;
    output: string | null;
    error: string | null;
    targetGone: boolean;
    manual: boolean;
  }): Promise<void> {
    // A Stop can delete the schedule while its already launched turn is still running.
    await this.store.update(params.scheduleId, (schedule) => {
      const now = this.now();
      const completedRuns = schedule.runs.map((run) =>
        run.id === params.runId
          ? {
              ...run,
              status: params.status,
              endedAt: now.toISOString(),
              agentId: params.agentId ?? run.agentId,
              output: params.output,
              error: params.error,
            }
          : run,
      );
      let updated: StoredSchedule = {
        ...schedule,
        runs: completedRuns,
        lastRunAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };

      if (params.targetGone) {
        // The target is permanently gone; retrying only burns the schedule down to
        // its expiry, so complete it now regardless of manual/scheduled origin.
        updated = completeSchedule(updated, now);
      } else if (updated.status === "completed") {
        // Completed concurrently (e.g. the target agent was archived mid-run);
        // record the run outcome but leave the schedule terminal — don't advance.
      } else if (params.manual) {
        // Manual one-shot runs do not advance the cadence or recompute completion.
      } else if (shouldCompleteSchedule(updated, now)) {
        updated = completeSchedule(updated, now);
      } else if (updated.status === "paused") {
        updated = {
          ...updated,
          nextRunAt: null,
        };
      } else {
        // Every runner invocation has a recorded run with this id.
        const finishedRun = completedRuns.find((run) => run.id === params.runId)!;
        updated = {
          ...updated,
          nextRunAt: nextRunAfterSlot(updated, finishedRun.scheduledFor, now),
        };
      }

      return updated;
    });
  }

  private async recordRunWorkspace(params: {
    scheduleId: string;
    runId: string;
    workspaceId: string;
    agentId: string | null;
  }): Promise<void> {
    const updatedSchedule = await this.store.update(params.scheduleId, (schedule) => ({
      ...schedule,
      updatedAt: this.now().toISOString(),
      runs: schedule.runs.map((run) =>
        run.id === params.runId && run.status === "running"
          ? {
              ...run,
              workspaceId: params.workspaceId,
              agentId: params.agentId,
            }
          : run,
      ),
    }));
    requireSchedule(updatedSchedule, params.scheduleId);
  }

  private async executeSchedule(
    schedule: StoredSchedule,
    runId: string,
  ): Promise<ScheduleExecutionResult> {
    if (schedule.target.type === "agent") {
      const wrappedPrompt = formatSystemNotificationPrompt(buildScheduleFireBody(schedule, runId));
      const record = await this.agentStorage.get(schedule.target.agentId);
      if (!record) {
        throw new ScheduleTargetGoneError(`Agent ${schedule.target.agentId} no longer exists`);
      }
      if (record.archivedAt) {
        throw new ScheduleTargetGoneError(`Agent ${schedule.target.agentId} is archived`);
      }

      const caller = defaultScheduleCaller(schedule.id);
      const agent = await ensureAgentLoaded(schedule.target.agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        caller,
        logger: this.logger,
      });
      if (this.agentManager.hasInFlightRun(agent.id)) {
        throw new Error(`Agent ${agent.id} already has an active run`);
      }
      const result = await startAgentRun(this.agentManager, agent.id, wrappedPrompt, this.logger, {
        replaceRunning: true,
        activeTurnBehavior: "steer",
        caller,
      });
      void takeOverOnceAccepted({
        prompt: wrappedPrompt,
        result,
        takeOver: () => this.agentManager.supersedePendingResume(agent.id),
      });
      const waitResult = await this.agentManager.waitForAgentEvent(agent.id, {
        waitForActive: true,
      });
      if (waitResult.permission) {
        throw new Error(`Scheduled agent ${agent.id} is waiting for permission`);
      }
      if (waitResult.status === "error") {
        throw new Error(waitResult.lastMessage ?? `Scheduled agent ${agent.id} failed`);
      }
      return {
        agentId: agent.id,
        output: buildRunOutput({
          output: null,
          timelineText: "",
          finalText: waitResult.lastMessage ?? "",
        }),
      };
    }

    const config = schedule.target.type === "new-agent" ? schedule.target.config : null;
    if (!config) {
      throw new Error(`Schedule ${schedule.id} target changed during execution`);
    }
    return this.executeNewAgent(schedule, runId, config);
  }

  private async executeNewAgent(
    schedule: StoredSchedule,
    runId: string,
    config: NewAgentConfig,
  ): Promise<ScheduleExecutionResult> {
    const retainWorkspace = retainsWorkspace(config);
    let workspace: PersistedWorkspaceRecord | null = null;
    let agentId: string | null = null;
    try {
      const target = retainWorkspace
        ? await this.resolveRetainedSession(schedule, config)
        : await this.createFreshRunTarget(
            config,
            schedule.prompt,
            defaultScheduleCaller(schedule.id),
          );
      workspace = target.workspace;
      await this.recordRunWorkspace({
        scheduleId: schedule.id,
        runId,
        workspaceId: workspace.workspaceId,
        agentId: target.agentId,
      });

      let runtimeKey = target.runtimeKey;
      agentId = target.agentId;
      if (!agentId) {
        const created = await this.createScheduledAgent(schedule, runId, config, workspace);
        agentId = created.snapshot.id;
        if (retainWorkspace) {
          const createdAgentId = agentId;
          const createdRuntimeKey = effectiveAgentSettingsKey(created.snapshot);
          runtimeKey = createdRuntimeKey;
          await this.updateRetainedSession(schedule.id, (session) => ({
            ...session,
            agentId: createdAgentId,
            runtimeKey: createdRuntimeKey,
          }));
        }
        await this.recordRunWorkspace({
          scheduleId: schedule.id,
          runId,
          workspaceId: workspace.workspaceId,
          agentId,
        });
        if (created.initialPromptError) throw created.initialPromptError;
      }

      const promptStart = retainWorkspace
        ? await this.retainedPromptStart(schedule.id, workspace.workspaceId, agentId, runtimeKey)
        : undefined;
      return await this.runScheduledAgent(
        agentId,
        schedule.prompt,
        defaultScheduleCaller(schedule.id),
        promptStart,
      );
    } finally {
      if (
        workspace &&
        !retainWorkspace &&
        shouldArchiveScheduleRunWorkspace({ agentId, archiveOnFinish: config.archiveOnFinish })
      ) {
        try {
          await this.archiveWorkspace(workspace.workspaceId);
        } catch (error) {
          this.logger.warn(
            {
              err: error,
              agentId,
              workspaceId: workspace.workspaceId,
              scheduleId: schedule.id,
              runId,
            },
            "Failed to archive scheduled workspace after run",
          );
        }
      }
    }
  }

  private async createFreshRunTarget(
    config: NewAgentConfig,
    prompt: string,
    caller: DaemonCaller,
  ): Promise<RetainedRunTarget> {
    await this.assertNewAgentCwdDirectory(config.cwd);
    return {
      workspace: await this.createScheduleRunWorkspace(config, prompt, caller),
      agentId: null,
    };
  }

  private createScheduledAgent(
    schedule: StoredSchedule,
    runId: string,
    config: NewAgentConfig,
    workspace: PersistedWorkspaceRecord,
  ): ReturnType<BoundCreateAgentCommand> {
    const runConfig = { ...config, cwd: workspace.cwd };
    return this.createAgent({
      kind: "mcp",
      provider: formatScheduleProviderModel(runConfig),
      config: buildScheduleAgentConfig(runConfig),
      cwd: workspace.cwd,
      workspaceId: workspace.workspaceId,
      title: resolveScheduleAgentTitle(config, schedule.prompt),
      labels: {
        "paseo.schedule-id": schedule.id,
        "paseo.schedule-run": runId,
      },
      mode: config.modeId,
      thinking: config.thinkingOptionId,
      unattended: true,
      promptFailure: "return-error",
      subscribe: false,
      caller: defaultScheduleCaller(schedule.id),
    });
  }

  private async runScheduledAgent(
    agentId: string,
    prompt: string,
    caller: DaemonCaller,
    promptStart?: ForegroundPromptStart,
  ): Promise<ScheduleExecutionResult> {
    const result = await this.agentManager.runAgent(agentId, prompt, { caller }, promptStart);
    const waitResult = await this.agentManager.waitForAgentEvent(agentId, { waitForActive: true });
    if (result.canceled) throw new Error(`Scheduled agent ${agentId} was canceled`);
    if (waitResult.permission)
      throw new Error(`Scheduled agent ${agentId} is waiting for permission`);
    // A retained session can still have an assistant reply from an earlier run.
    const lastMessage = promptStart ? null : waitResult.lastMessage;
    if (waitResult.status === "error") {
      throw new Error(lastMessage ?? `Scheduled agent ${agentId} failed`);
    }
    return {
      agentId,
      output: buildRunOutput({
        output: lastMessage ?? null,
        timelineText: curateAgentActivity(result.timeline),
        finalText: result.finalText,
      }),
    };
  }

  private async retainedPromptStart(
    scheduleId: string,
    workspaceId: string,
    agentId: string,
    runtimeKey?: string,
  ): Promise<ForegroundPromptStart> {
    const workspace = await this.getRetainedWorkspace(workspaceId);
    if (!workspace || workspace.archivedAt)
      throw new Error("Schedule-owned workspace is unavailable");
    const record = await this.requireOwnedAgent(scheduleId, workspaceId, agentId);
    if (record.archivedAt) throw new Error("Schedule-owned agent was archived before dispatch");
    this.assertRetainedAgentIdle(agentId);
    const validateSettings = () => {
      const agent = this.agentManager.getAgent(agentId);
      if (
        !agent ||
        agent.workspaceId !== workspaceId ||
        effectiveAgentSettingsKey(agent) !== runtimeKey
      ) {
        throw new Error(
          "Schedule-owned agent settings changed. Restore its model and approval settings or archive the agent.",
        );
      }
      if (this.agentManager.hasPendingPermissions(agentId)) {
        throw new Error(`Schedule-owned agent ${agentId} is waiting for permission`);
      }
    };
    validateSettings();
    return new ForegroundPromptStart(agentId, undefined, validateSettings);
  }

  private async requireOwnedAgent(scheduleId: string, workspaceId: string, agentId: string) {
    const record = await this.agentStorage.get(agentId);
    if (
      !record ||
      record.workspaceId !== workspaceId ||
      record.labels["paseo.schedule-id"] !== scheduleId
    ) {
      throw new Error("Schedule-owned agent is unavailable or its ownership changed");
    }
    if (
      !record.archivedAt &&
      !this.agentManager.getAgent(record.id) &&
      (record.lastStatus === "running" || record.attentionReason === "permission")
    ) {
      throw new Error(
        `Schedule-owned agent ${record.id} has an unresolved run or permission request`,
      );
    }
    return record;
  }

  private assertRetainedSessionCanDetach(schedule: StoredSchedule): void {
    if (this.runningScheduleIds.has(schedule.id)) {
      throw new ScheduleStateConflictError(`Schedule ${schedule.id} is already running`);
    }
    if (schedule.retainedSession?.agentId) {
      this.assertRetainedAgentIdle(schedule.retainedSession.agentId);
    }
  }

  private assertRetainedAgentIdle(agentId: string): void {
    if (
      this.agentManager.hasInFlightRun(agentId) ||
      this.agentManager.hasPendingPermissions(agentId) ||
      this.agentManager.getAgent(agentId)?.pendingTurnClaim
    ) {
      throw new Error(`Schedule-owned agent ${agentId} is busy or waiting for permission`);
    }
  }

  private async updateRetainedSession(
    scheduleId: string,
    update: (session: RetainedSession) => RetainedSession,
  ): Promise<void> {
    const schedule = await this.store.update(scheduleId, (current) => {
      if (!current.retainedSession) throw new Error("Schedule-owned session is missing");
      return { ...current, retainedSession: update(current.retainedSession) };
    });
    requireSchedule(schedule, scheduleId);
  }

  private getRetainedWorkspace(workspaceId: string): Promise<PersistedWorkspaceRecord | null> {
    if (!this.getWorkspace) throw new Error("Schedule workspace lookup is unavailable");
    return this.getWorkspace(workspaceId);
  }

  private async findRetainedRunTarget(
    schedule: StoredSchedule,
    config: NewAgentConfig,
    configKey: string,
  ): Promise<RetainedRunTarget | null> {
    const previous = schedule.retainedSession;
    if (!previous) return null;
    // Before creation finishes, a missing ID can't distinguish a failed create from
    // an unrecorded success. An explicit switch to Fresh clears this reservation.
    if (!previous.workspaceId || !previous.agentId) {
      throw new Error(
        "Session provisioning is incomplete. Inspect the previous run, then save New workspace and agent to reset the session.",
      );
    }
    this.assertRetainedAgentIdle(previous.agentId);
    const workspace = await this.getRetainedWorkspace(previous.workspaceId);
    if (!workspace) throw new Error("Schedule-owned workspace is unavailable");
    if (workspace.archivedAt) return null;

    const record = await this.requireOwnedAgent(
      schedule.id,
      workspace.workspaceId,
      previous.agentId,
    );
    if (previous.cwd !== config.cwd || previous.isolation !== (config.isolation ?? "local")) {
      return null;
    }
    const stats = await stat(workspace.cwd);
    if (!stats.isDirectory()) throw new Error("Schedule-owned workspace is unavailable");
    if (
      config.sessionPolicy !== "shared-agent" ||
      record.archivedAt ||
      previous.configKey !== configKey
    ) {
      return { workspace, agentId: null };
    }
    if (
      record.provider !== resolveProviderModel(formatScheduleProviderModel(config)).provider ||
      record.cwd !== workspace.cwd
    ) {
      throw new Error("Schedule-owned agent configuration changed outside the schedule");
    }
    if (!record.persistence && !this.agentManager.getAgent(record.id)) {
      throw new Error("Schedule-owned agent has no resumable provider session");
    }
    await ensureAgentLoaded(record.id, {
      caller: defaultScheduleCaller(schedule.id),
      agentManager: this.agentManager,
      agentStorage: this.agentStorage,
      logger: this.logger,
    });
    const latest = await this.requireOwnedAgent(schedule.id, workspace.workspaceId, record.id);
    if (latest.archivedAt) {
      await this.agentManager
        .closeAgent(record.id, { caller: defaultScheduleCaller(schedule.id) })
        .catch((error: unknown) => {
          this.logger.warn(
            { err: error, agentId: record.id },
            "Failed to close concurrently archived agent",
          );
        });
      throw new Error(`Agent is archived: ${record.id}`);
    }
    return { workspace, agentId: record.id, runtimeKey: previous.runtimeKey };
  }

  private async resolveRetainedSession(
    schedule: StoredSchedule,
    config: NewAgentConfig,
  ): Promise<RetainedRunTarget> {
    const {
      sessionPolicy: _policy,
      archiveOnFinish: _archive,
      isolation = "local",
      ...settings
    } = config;
    const configKey = settingsKey(settings);
    const previous = await this.findRetainedRunTarget(schedule, config, configKey);
    if (previous?.agentId) return previous;

    let workspace = previous?.workspace;
    if (!workspace) await this.assertNewAgentCwdDirectory(config.cwd);
    const updated = await this.store.update(schedule.id, (current) => ({
      ...current,
      retainedSession: {
        cwd: config.cwd,
        isolation,
        configKey,
        workspaceId: workspace?.workspaceId ?? null,
        agentId: null,
      },
    }));
    requireSchedule(updated, schedule.id);
    if (!workspace) {
      workspace = await this.createScheduleRunWorkspace(
        config,
        schedule.prompt,
        defaultScheduleCaller(schedule.id),
      );
      const workspaceId = workspace.workspaceId;
      await this.updateRetainedSession(schedule.id, (session) => ({ ...session, workspaceId }));
    }
    return { workspace, agentId: null };
  }

  private async createScheduleRunWorkspace(
    config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
    prompt: string,
    caller: DaemonCaller,
  ): Promise<PersistedWorkspaceRecord> {
    const firstAgentContext = { prompt };
    switch (config.isolation ?? "local") {
      case "local":
        return this.createDirectoryWorkspace({ cwd: config.cwd, firstAgentContext, caller });
      case "worktree":
        return (
          await this.createPaseoWorktreeWorkspace({ cwd: config.cwd, firstAgentContext, caller })
        ).workspace;
    }
  }

  private async assertNewAgentCwdDirectory(cwd: string): Promise<void> {
    try {
      const stats = await stat(cwd);
      if (!stats.isDirectory()) {
        throw new ScheduleTargetGoneError(`Working directory ${cwd} is not a directory`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ScheduleTargetGoneError(`Working directory ${cwd} no longer exists`);
      }
      throw error;
    }
  }
}

function buildScheduleAgentConfig(
  config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
): AgentSessionConfig {
  return {
    provider: config.provider,
    cwd: config.cwd,
    modeId: config.modeId,
    model: config.model,
    thinkingOptionId: config.thinkingOptionId,
    title: config.title,
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01.
    providerOptions: foldFeatureValues(config).providerOptions,
    systemPrompt: config.systemPrompt,
    mcpServers: config.mcpServers as AgentSessionConfig["mcpServers"],
  };
}

function resolveScheduleAgentTitle(
  config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
  prompt: string,
): string {
  return (
    resolveCreateAgentTitles({
      configTitle: config.title,
      initialPrompt: prompt,
    }).provisionalTitle ?? ""
  );
}

function formatScheduleProviderModel(
  config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
): string {
  return formatProviderModel(config.provider, config.model);
}
