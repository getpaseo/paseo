import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { PaseoAgentConfig, PaseoApi } from "@getpaseo/client";
import {
  defineAgentTool,
  type AgentToolContext,
  type AgentToolDefinition,
  type AgentToolResult,
  type PluginHookAgent,
  type PluginNotifications,
  type PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  StudioResultReportSchema,
  TaskRecordSchema,
  WorkOrderDraftSchema,
  WorkOrderSchema,
  type StudioArtifact,
  type StudioProjectState,
  type StudioResultReport,
  type TaskAttempt,
  type TaskRecord,
  type TaskRecordStatus,
  type WorkOrder,
} from "../shared/work-order.js";
import { formatReworkPrompt, formatWorkOrderPrompt, sceneTemplate } from "./work-order-prompt.js";
import { isStudioSession, isStudioWorker } from "./studio-prompt.js";
import {
  assertOrderOutputInsideScenes,
  fileSizeOf,
  isPathInside,
  resolveOrderOutputPath,
  StudioStoreError,
  studioSubdirectories,
  StudioTaskStore,
} from "./task-store.js";

const DEFAULT_ATTEMPT = 1;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Paseo tools a worker must not call. A worker that forks agents or workspaces takes the closed
 * loop out of the Master's hands, so dispatch removes them by default.
 */
const ORCHESTRATION_TOOL_NAMES = [
  "create_agent",
  "create_workspace",
  "send_agent_prompt",
  "kill_agent",
  "cancel_agent",
  "archive_agent",
] as const;

const StudioInitTaskInput = z.object({
  projectId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  canvasWidth: z.number().int().min(16).max(7680).default(1080),
  canvasHeight: z.number().int().min(16).max(7680).default(1920),
  fps: z.number().int().min(1).max(120).default(30),
  totalDurationMs: z.number().int().positive().optional(),
});

const StudioDispatchInput = z.object({
  workOrder: WorkOrderDraftSchema,
  provider: z.string().min(1).describe("Worker provider and model in provider/model format."),
  title: z.string().min(1).optional(),
  modeId: z.string().min(1).optional(),
  disableOrchestrationTools: z.boolean().default(true),
});

const StudioReworkInput = z.object({
  taskId: z.string().min(1),
  feedback: z.string().min(1),
  extendTimeoutMs: z.number().int().positive().optional(),
});

const StudioTaskStatusInput = z.object({
  taskId: z.string().min(1).optional(),
});

export interface StudioTurnInput {
  agent: PluginHookAgent;
  outcome: PluginTurnOutcome;
}

export interface StudioOrchestratorOptions {
  store: StudioTaskStore;
  paseo?: PaseoApi;
  notifications: PluginNotifications;
  now?: () => Date;
}

/** Marks a worker agent so `agent.open.before` can tell it from a Master session. */
export const STUDIO_TASK_METADATA_KEY = "studio-orchestrator/taskId";

/**
 * The tools one session opens with. A worker gets `studio_report_result`; a Video Director
 * session gets the Master tools; any other session keeps the tools it came with. The metadata
 * check covers a worker's first open, which runs before its task record exists.
 */
export function toolsForOpen(
  orchestrator: StudioOrchestrator,
  request: {
    agentId: string;
    metadata: Readonly<Record<string, unknown>>;
    tools?: AgentToolDefinition[];
  },
): AgentToolDefinition[] {
  const isWorker = orchestrator.isWorkerAgent(request.agentId) || isStudioWorker(request.metadata);
  if (isWorker) return orchestrator.workerTools();
  return isStudioSession(request.metadata) ? [...orchestrator.tools] : [...(request.tools ?? [])];
}

export class StudioOrchestrator {
  private readonly store: StudioTaskStore;
  private paseo: PaseoApi | null;
  private readonly notifications: PluginNotifications;
  private readonly now: () => Date;
  private readonly deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeReports = new Map<string, StudioResultReport>();
  readonly tools: readonly AgentToolDefinition[];

  constructor(options: StudioOrchestratorOptions) {
    this.store = options.store;
    this.paseo = options.paseo ?? null;
    this.notifications = options.notifications;
    this.now = options.now ?? (() => new Date());
    this.tools = [
      this.initTaskTool(),
      this.dispatchTool(),
      this.requestReworkTool(),
      this.taskStatusTool(),
    ];
  }

  bindPaseo(paseo: PaseoApi): void {
    this.paseo ??= paseo;
  }

  private requirePaseo(): PaseoApi {
    if (!this.paseo) {
      throw new Error("StudioOrchestrator does not have a bound PaseoApi client yet");
    }
    return this.paseo;
  }

  /** The report tool alone, handed to tracked workers through `agent.open.before`. */
  workerTools(): AgentToolDefinition[] {
    return [this.reportTool()];
  }

  isWorkerAgent(agentId: string): boolean {
    return this.activeReports.has(agentId) || this.deadlines.has(agentId);
  }

  dispose(): void {
    for (const timer of this.deadlines.values()) clearTimeout(timer);
    this.deadlines.clear();
  }

  initTaskTool(): AgentToolDefinition {
    return defineAgentTool({
      name: "studio_init_task",
      title: "Initialize studio project",
      description:
        "Create the studio project layout in the current workspace: scenes/, assets/, previews/, output/, and .studio/task.json. Returns the absolute paths.",
      input: StudioInitTaskInput,
      execute: (input, context) => this.initTask(input, context),
    });
  }

  dispatchTool(): AgentToolDefinition {
    return defineAgentTool({
      name: "studio_dispatch_work_order",
      title: "Dispatch studio work order",
      description:
        "Create a worker agent in this workspace, give it one scene work order, and track it. The worker reports back with studio_report_result; the Master is notified when its turn ends.",
      input: StudioDispatchInput,
      execute: (input, context) => this.dispatchWorkOrder(input, context),
    });
  }

  reportTool(): AgentToolDefinition {
    return defineAgentTool({
      name: "studio_report_result",
      title: "Report studio result",
      description:
        "Report a finished scene task: artifact paths (relative to your working directory, or absolute inside it), acceptance results, and status. Finish every turn with this call.",
      input: StudioResultReportSchema,
      execute: (report, context) => this.recordReport(report, context),
    });
  }

  requestReworkTool(): AgentToolDefinition {
    return defineAgentTool({
      name: "studio_request_rework",
      title: "Request studio rework",
      description:
        "Send reviewer feedback to a tracked worker on its existing session. Stops once the work order's maxReworks is reached.",
      input: StudioReworkInput,
      execute: (input, context) => this.requestRework(input, context),
    });
  }

  taskStatusTool(): AgentToolDefinition {
    return defineAgentTool({
      name: "studio_get_task_status",
      title: "Get studio task status",
      description:
        "Read the studio project state: canvas defaults, every task with its attempts, status, deadline, and latest report.",
      input: StudioTaskStatusInput,
      execute: (input, context) => this.taskStatus(input, context),
    });
  }

  private async initTask(
    input: z.output<typeof StudioInitTaskInput>,
    context: AgentToolContext,
  ): Promise<AgentToolResult> {
    this.bindPaseo(context.paseo);
    const actor = actorOf(context);
    await Promise.all(
      studioSubdirectories.map((name) => mkdir(join(actor.cwd, name), { recursive: true })),
    );
    const project = await this.store.initialize(actor.cwd, {
      projectId: input.projectId ?? basename(actor.cwd),
      title: input.title ?? null,
      canvasWidth: input.canvasWidth,
      canvasHeight: input.canvasHeight,
      fps: input.fps,
      totalDurationMs: input.totalDurationMs ?? null,
    });
    const paths = {
      scenes: resolve(actor.cwd, "scenes"),
      assets: resolve(actor.cwd, "assets"),
      previews: resolve(actor.cwd, "previews"),
      output: resolve(actor.cwd, "output"),
      manifest: this.store.manifestPath(actor.cwd),
    };
    return ok(
      `Studio project "${project.projectId}" is ready. Scene HTML goes in ${paths.scenes}.`,
      {
        project,
        paths,
      },
    );
  }

  private async dispatchWorkOrder(
    input: z.output<typeof StudioDispatchInput>,
    context: AgentToolContext,
  ): Promise<AgentToolResult> {
    this.bindPaseo(context.paseo);
    const actor = actorOf(context);
    const manifest = await this.store.requireManifest(actor.cwd);
    const order = await this.resolveOrder(actor.cwd, manifest, input.workOrder);
    const record = await this.startWorker({
      order,
      actor,
      provider: input.provider,
      title: input.title,
      modeId: input.modeId,
      disableOrchestrationTools: input.disableOrchestrationTools,
    });
    return ok(
      `Dispatched task ${record.taskId} (scene ${order.sceneId}) to worker ${record.workerAgentId}. Its deadline is ${record.deadlineAt}.`,
      { task: record },
    );
  }

  private async recordReport(
    report: StudioResultReport,
    context: AgentToolContext,
  ): Promise<AgentToolResult> {
    this.bindPaseo(context.paseo);
    const cwd = context.agent.cwd;
    const task = await this.taskForReport(report.taskId, context.agent.id);
    if (!task) return fail("This agent is not running a studio task this report can attach to.");
    if (task.status !== "running") {
      return fail(`Task ${task.taskId} is ${task.status}; it no longer accepts reports.`);
    }

    const missing = await this.missingArtifacts(cwd, report.artifacts);
    this.activeReports.set(context.agent.id, report);
    await this.store.saveTask({
      cwd,
      record: TaskRecordSchema.parse({ ...task, lastReport: report, updatedAt: this.isoNow() }),
    });
    if (missing.length > 0) {
      return fail(
        `Report stored, but these artifacts are missing, not regular files, or outside the workspace: ${missing.join(", ")}`,
      );
    }
    return ok(`Stored report for task ${task.taskId} with status ${report.status}.`, {
      taskId: task.taskId,
      status: report.status,
    });
  }

  private async requestRework(
    input: z.output<typeof StudioReworkInput>,
    context: AgentToolContext,
  ): Promise<AgentToolResult> {
    this.bindPaseo(context.paseo);
    const cwd = context.agent.cwd;
    const task = await this.store.getTask(cwd, input.taskId);
    if (!task) return fail(`No task ${input.taskId} in ${cwd}.`);

    // Reaching maxReworks needs no further rework; sending another attempt from there would run one.
    const { maxReworks } = task.workOrder;
    if (task.attempt + 1 > maxReworks) {
      await this.saveStatus(cwd, task, "exhausted", input.feedback);
      return fail(
        `Task ${task.taskId} reached its stop-loss: attempt ${task.attempt} of max ${maxReworks} made no progress. Fix the scene yourself or dispatch a new work order.`,
      );
    }
    if (task.status === "running") {
      return fail(
        `Task ${task.taskId} is still running (deadline ${task.deadlineAt}). Wait for its turn to end before requesting rework.`,
      );
    }

    const attempt = task.attempt + 1;
    const history: TaskAttempt[] = [
      ...task.history,
      { attempt, startedAt: this.isoNow(), feedback: input.feedback },
    ];
    const updated = await this.save(
      cwd,
      task,
      {
        attempt,
        status: "running",
        history,
        timeoutMs: input.extendTimeoutMs ?? task.timeoutMs,
        deadlineAt: this.deadlineFrom(input.extendTimeoutMs ?? task.timeoutMs),
      },
      { restartTimeout: input.extendTimeoutMs ?? task.timeoutMs },
    );
    await this.requirePaseo()
      .agents.ref(updated.workerAgentId)
      .send(formatReworkPrompt(updated.workOrder, attempt, input.feedback));
    return ok(`Rework attempt ${attempt}/${maxReworks} sent to worker ${updated.workerAgentId}.`, {
      task: updated,
    });
  }

  private async taskStatus(
    input: z.output<typeof StudioTaskStatusInput>,
    context: AgentToolContext,
  ): Promise<AgentToolResult> {
    this.bindPaseo(context.paseo);
    const manifest = await this.store.readManifest(context.agent.cwd);
    if (!manifest) {
      return ok("No studio project in this workspace yet. Call studio_init_task to create one.", {
        status: "uninitialized",
      });
    }
    const tasks = selectTasks(manifest, input.taskId);
    if (input.taskId?.length && tasks.length === 0) {
      return fail(`No task ${input.taskId} in ${context.agent.cwd}.`);
    }
    const summary = input.taskId?.length
      ? summarizeTask(tasks[0]!)
      : summarizeProject(manifest, tasks);
    return ok(summary, { project: manifest, tasks });
  }

  private async startWorker(input: {
    order: WorkOrder;
    actor: { cwd: string; agentId: string };
    provider: string;
    title?: string;
    modeId?: string;
    disableOrchestrationTools: boolean;
  }): Promise<TaskRecord> {
    const { actor, order } = input;
    const config: PaseoAgentConfig = {
      provider: input.provider,
      ...(input.modeId ? { modeId: input.modeId } : {}),
      ...(input.disableOrchestrationTools
        ? { paseoTools: { disabledTools: [...ORCHESTRATION_TOOL_NAMES] } }
        : {}),
    };
    const handle = await this.requirePaseo().agents.create({
      config,
      cwd: actor.cwd,
      parent: actor.agentId,
      title: input.title ?? `Studio scene ${order.sceneId}`,
      prompt: formatWorkOrderPrompt(order),
      background: false,
      metadata: {
        [STUDIO_TASK_METADATA_KEY]: order.taskId,
        studioRole: "worker",
      },
    });

    const startedAt = this.isoNow();
    const record = TaskRecordSchema.parse({
      taskId: order.taskId,
      workOrder: order,
      parentAgentId: actor.agentId,
      workerAgentId: handle.id,
      workspaceId: handle.current()?.workspaceId ?? null,
      cwd: actor.cwd,
      attempt: DEFAULT_ATTEMPT,
      status: "running",
      timeoutMs: order.executionTimeoutMs,
      deadlineAt: this.deadlineFrom(order.executionTimeoutMs),
      lastReport: null,
      history: [{ attempt: DEFAULT_ATTEMPT, startedAt }],
      createdAt: startedAt,
      updatedAt: startedAt,
    });
    const saved = await this.store.saveTask({ cwd: actor.cwd, record });
    this.armDeadline(saved);
    return saved;
  }

  private async resolveOrder(
    cwd: string,
    manifest: StudioProjectState,
    draft: z.output<typeof WorkOrderDraftSchema>,
  ): Promise<WorkOrder> {
    const taskId = draft.taskId ?? `task_${randomUUID()}`;
    if (await this.store.getTask(cwd, taskId)) {
      throw new StudioStoreError(`Task ${taskId} already exists in ${cwd}.`);
    }
    const order = WorkOrderSchema.parse({
      ...draft,
      taskId,
      projectId: draft.projectId ?? manifest.projectId,
      canvasWidth: draft.canvasWidth ?? manifest.canvasWidth,
      canvasHeight: draft.canvasHeight ?? manifest.canvasHeight,
      fps: draft.fps ?? manifest.fps,
    });
    if (order.endMs <= order.startMs) {
      throw new StudioStoreError(
        `Work order ${taskId} ends at ${order.endMs}ms, not after its start ${order.startMs}ms.`,
      );
    }
    await assertOrderOutputInsideScenes(cwd, order.outputPath);
    await this.ensureSceneFile(cwd, order);
    return order;
  }

  /** A worker rewrites its scene file, so a missing path gets a placeholder it can replace. */
  private async ensureSceneFile(cwd: string, order: WorkOrder): Promise<void> {
    const path = resolveOrderOutputPath(cwd, order.outputPath);
    if ((await fileSizeOf(path)) !== null) return;
    if (extname(path).toLowerCase() !== ".html") {
      throw new StudioStoreError(
        `Scene output ${order.outputPath} must be an .html file; render_scene only renders HTML.`,
      );
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, sceneTemplate(order), "utf8");
  }

  private async missingArtifacts(
    cwd: string,
    artifacts: readonly StudioArtifact[],
  ): Promise<string[]> {
    const missing: string[] = [];
    for (const artifact of artifacts) {
      const path = resolve(cwd, artifact.path);
      const inside = await isPathInside(cwd, path);
      if (!inside || (await fileSizeOf(path)) === null) missing.push(artifact.path);
    }
    return missing;
  }

  /** A report only attaches to the record its own worker runs. */
  private async taskForReport(taskId: string, agentId: string): Promise<TaskRecord | null> {
    const task = await this.store.getTaskByWorkerAgent(agentId);
    return task?.taskId === taskId ? task : null;
  }

  /** Called from `agent.turn.after` for every tracked worker. */
  async onTurnAfter({ agent, outcome }: StudioTurnInput): Promise<void> {
    const task = await this.store.getTaskByWorkerAgent(agent.id);
    if (!task) return;
    const report = this.activeReports.get(agent.id) ?? null;
    this.activeReports.delete(agent.id);
    this.clearDeadline(task.workerAgentId);
    if (report) {
      await this.appendReportRow(task.parentAgentId, task, report);
    }

    // Only a report from this turn counts; lastReport belongs to the attempt that sent it.
    // A deadline that fired while the turn was settling already recorded the outcome.
    if (task.status !== "running") return;
    const feedback = report ? undefined : turnContext(outcome);
    const nextStatus = advanceStatus(report, outcome);
    const finished = await this.finishAttempt(task, nextStatus, { report, feedback });
    await this.notifyMasterTurnFinished(finished, report, feedback);
  }

  private async finishAttempt(
    task: TaskRecord,
    status: TaskRecordStatus,
    { report, feedback }: { report: StudioResultReport | null; feedback?: string },
  ): Promise<TaskRecord> {
    const endedAt = this.isoNow();
    const history = task.history.map((entry) =>
      entry.attempt === task.attempt
        ? { ...entry, ...attemptOutcome(report, feedback, endedAt) }
        : entry,
    );
    return this.save(task.cwd, task, { status, history, deadlineAt: null });
  }

  private async notifyMasterTurnFinished(
    task: TaskRecord,
    report: StudioResultReport | null,
    feedback: string | undefined,
  ): Promise<void> {
    const artifactLines = report?.artifacts.length
      ? report.artifacts.map((artifact) => `- [${artifact.kind}] ${artifact.path}`)
      : [`- (no studio_report_result artifacts; check ${task.workOrder.outputPath})`];
    const acceptanceSummary = report
      ? `${report.acceptance.filter((check) => check.passed).length}/${report.acceptance.length} passed`
      : "not reported";
    const summaryText =
      report?.summary ?? feedback ?? "Worker turn ended without studio_report_result.";
    const body = [
      `<studio-task-notification>`,
      `taskId: ${task.taskId}`,
      `sceneId: ${task.workOrder.sceneId}`,
      `workerAgentId: ${task.workerAgentId}`,
      `status: ${task.status}`,
      `attempt: ${task.attempt}/${task.workOrder.maxReworks}`,
      `acceptance: ${acceptanceSummary}`,
      `summary: ${summaryText}`,
      `artifacts:\n${artifactLines.join("\n")}`,
      `next: Run video_check_scene and video_extract_keyframes on ${task.workOrder.outputPath}, then accept or call studio_request_rework.`,
      `</studio-task-notification>`,
    ].join("\n");
    try {
      await this.requirePaseo().agents.ref(task.parentAgentId).send(body);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    }
  }

  private async appendReportRow(
    parentAgentId: string,
    task: TaskRecord,
    report: StudioResultReport,
  ): Promise<void> {
    const passed = report.acceptance.filter((check) => check.passed).length;
    try {
      await this.requirePaseo()
        .agents.ref(parentAgentId)
        .timeline.append({
          type: "plugin",
          id: `studio-task-${task.taskId}`,
          kind: "studio-task-report",
          version: 1,
          data: {
            taskId: task.taskId,
            sceneId: task.workOrder.sceneId,
            attempt: task.attempt,
            status: report.status,
            summary: report.summary,
            artifacts: report.artifacts.map((artifact) => artifact.path),
            acceptance: { passed, total: report.acceptance.length },
          },
        });
    } catch (error) {
      // A timeline row is a convenience; the manifest and task status carry the same facts.
      if (!(error instanceof Error)) throw error;
    }
  }

  private async saveStatus(
    cwd: string,
    task: TaskRecord,
    status: TaskRecordStatus,
    feedback: string,
  ): Promise<TaskRecord> {
    const history = task.history.map((entry) =>
      entry.attempt === task.attempt ? { ...entry, endedAt: this.isoNow(), feedback } : entry,
    );
    return this.save(cwd, task, { status, history, deadlineAt: null }, { stopTimeout: true });
  }

  private async save(
    cwd: string,
    task: TaskRecord,
    changes: Partial<
      Pick<TaskRecord, "attempt" | "status" | "history" | "timeoutMs" | "deadlineAt">
    >,
    timers: { stopTimeout?: boolean; restartTimeout?: number } = {},
  ): Promise<TaskRecord> {
    const saved = await this.store.saveTask({
      cwd,
      record: TaskRecordSchema.parse({ ...task, ...changes, updatedAt: this.isoNow() }),
    });
    if (timers.stopTimeout) this.clearDeadline(saved.workerAgentId);
    if (timers.restartTimeout !== undefined) this.armDeadline(saved, timers.restartTimeout);
    return saved;
  }

  private deadlineFrom(timeoutMs: number): string {
    const delay = Math.min(timeoutMs, MAX_TIMER_DELAY_MS);
    return new Date(this.now().getTime() + delay).toISOString();
  }

  private armDeadline(task: TaskRecord, timeoutMs?: number): void {
    this.clearDeadline(task.workerAgentId);
    const delay = Math.min(timeoutMs ?? task.timeoutMs, MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => {
      this.deadlines.delete(task.workerAgentId);
      this.onDeadline(task.taskId, task.workerAgentId).catch(reportDeadlineFailure);
    }, delay);
    timer.unref?.();
    this.deadlines.set(task.workerAgentId, timer);
  }

  private clearDeadline(workerAgentId: string): void {
    const timer = this.deadlines.get(workerAgentId);
    if (timer) clearTimeout(timer);
    this.deadlines.delete(workerAgentId);
  }

  /**
   * Stop-loss for a worker that outlives its order. The cancel interrupts the worker's turn, so
   * its own `agent.turn.after` sees status `timed_out` and leaves it alone.
   */
  private async onDeadline(taskId: string, workerAgentId: string): Promise<void> {
    const task = await this.store.getTaskByWorkerAgent(workerAgentId);
    if (!task || task.taskId !== taskId || task.status !== "running") return;

    this.activeReports.delete(workerAgentId);
    const timedOut = await this.save(task.cwd, task, { status: "timed_out", deadlineAt: null });
    // The record is already `timed_out`, so if this throws the Master still hears about it.
    await this.cancelWorker(workerAgentId);
    await this.notifyDeadline(timedOut);
  }

  private async cancelWorker(workerAgentId: string): Promise<void> {
    const handle = this.requirePaseo().agents.ref(workerAgentId);
    try {
      await handle.cancel();
    } catch (error) {
      // A worker that already stopped refuses the cancel; the timeout is recorded either way.
      if (!(error instanceof Error)) throw error;
    }
  }

  private async notifyDeadline(task: TaskRecord): Promise<void> {
    const timeoutMs = task.timeoutMs;
    try {
      await this.requirePaseo()
        .agents.ref(task.parentAgentId)
        .send(
          `Task ${task.taskId} (scene ${task.workOrder.sceneId}, worker ${task.workerAgentId}) passed its ${timeoutMs}ms deadline on attempt ${task.attempt} and was canceled, so it is marked timed_out. Inspect ${task.workOrder.outputPath} with video_check_scene, then request rework or dispatch a new work order.`,
        );
    } catch (error) {
      // The in-app notification below still reaches the user when the Master cannot take the prompt.
      if (!(error instanceof Error)) throw error;
    }
    await this.notifications.send({
      title: "Studio task timed out",
      body: `${task.workOrder.sceneId} exceeded ${timeoutMs}ms on attempt ${task.attempt} and was canceled.`,
      key: `studio-timeout-${task.taskId}-${task.attempt}`,
      open: { type: "agent", agentId: task.workerAgentId },
    });
  }

  private isoNow(): string {
    return this.now().toISOString();
  }
}

function actorOf(context: AgentToolContext): { cwd: string; agentId: string } {
  return { cwd: context.agent.cwd, agentId: context.agent.id };
}

/**
 * A rejected deadline has nobody to answer to. Throw the failure out of the timer callback, so it
 * reaches the host's uncaught-error reporting instead of disappearing.
 */
function reportDeadlineFailure(error: unknown): void {
  setImmediate(() => {
    throw error;
  });
}

function ok(text: string, structuredContent: Record<string, unknown>): AgentToolResult {
  return { text, structuredContent };
}

function fail(text: string): AgentToolResult {
  return { isError: true, text };
}

/**
 * Only a succeeded report completes a task; a failed, blocked, or missing report leaves the scene
 * unverified, which the Master reviews before it requests rework.
 */
function advanceStatus(
  report: StudioResultReport | null,
  outcome: PluginTurnOutcome,
): TaskRecordStatus {
  if (report?.status === "succeeded") return "completed";
  if (report?.status === "failed") return "failed";
  if (report?.status === "blocked") return "rework_requested";
  if (outcome.kind === "completed") return "rework_requested";
  return "failed";
}

function attemptOutcome(
  report: StudioResultReport | null,
  feedback: string | undefined,
  endedAt: string,
): Partial<TaskAttempt> {
  if (!report) return feedback ? { endedAt, feedback } : { endedAt };
  const blockedNote = report.status === "blocked" ? report.notes : undefined;
  const note = feedback ?? blockedNote;
  return {
    endedAt,
    summary: report.summary,
    artifacts: report.artifacts,
    ...(note ? { feedback: note } : {}),
  };
}

function turnContext(outcome: PluginTurnOutcome): string | undefined {
  switch (outcome.kind) {
    case "failed":
      return `Turn failed: ${outcome.error.message}`;
    case "canceled":
      return `Turn canceled: ${outcome.reason}`;
    case "completed":
      return undefined;
  }
}

function selectTasks(manifest: StudioProjectState, taskId?: string): TaskRecord[] {
  const tasks = Object.values(manifest.tasks);
  if (taskId === undefined) return tasks;
  return tasks.filter((task) => task.taskId === taskId);
}

function summarizeProject(manifest: StudioProjectState, tasks: TaskRecord[]): string {
  const header = [
    `Studio project ${manifest.projectId}${manifest.title ? ` (${manifest.title})` : ""}`,
    `Canvas ${manifest.canvasWidth}x${manifest.canvasHeight} at ${manifest.fps}fps`,
    `${tasks.length} task${tasks.length === 1 ? "" : "s"}`,
  ];
  return [...header, ...tasks.map(summarizeTask)].join("\n");
}

function summarizeTask(task: TaskRecord): string {
  const acceptance = task.lastReport
    ? `, acceptance ${task.lastReport.acceptance.filter((check) => check.passed).length}/${task.lastReport.acceptance.length}`
    : "";
  const deadline = task.deadlineAt ? `, deadline ${task.deadlineAt}` : "";
  return `${task.taskId} scene ${task.workOrder.sceneId}: ${task.status} attempt ${task.attempt}/${task.workOrder.maxReworks}${acceptance}${deadline}, output ${task.workOrder.outputPath}`;
}
