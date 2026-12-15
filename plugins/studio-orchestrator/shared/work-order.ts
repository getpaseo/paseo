import { z } from "zod";

/**
 * The contract a Master agent hands to a worker agent. `taskId` is assigned by the orchestrator,
 * so a caller builds every other field.
 */
export const WorkOrderSchema = z.object({
  taskId: z.string().min(1),
  projectId: z.string().min(1),
  sceneId: z.string().min(1),
  canvasWidth: z.number().int().positive(),
  canvasHeight: z.number().int().positive(),
  fps: z.number().int().positive(),
  startMs: z.number().int().min(0),
  endMs: z.number().int().positive(),
  outputPath: z.string().min(1),
  designSpec: z.string().min(1),
  acceptanceCriteria: z.array(z.string()),
  allowedPaths: z.array(z.string()).optional(),
  maxReworks: z.number().int().min(0).default(3),
  executionTimeoutMs: z.number().int().positive().default(300_000),
});

/** A work order before the orchestrator assigns `taskId`; ids, canvas, and timing may inherit defaults. */
export const WorkOrderDraftSchema = WorkOrderSchema.omit({
  taskId: true,
  projectId: true,
  canvasWidth: true,
  canvasHeight: true,
  fps: true,
}).extend({
  taskId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  canvasWidth: z.number().int().positive().optional(),
  canvasHeight: z.number().int().positive().optional(),
  fps: z.number().int().positive().optional(),
});

export const StudioArtifactSchema = z.object({
  kind: z.enum(["scene", "asset", "preview", "output", "other"]),
  path: z.string().min(1),
  mimeType: z.string().min(1).optional(),
  bytes: z.number().int().min(0).optional(),
});

export const StudioAcceptanceCheckSchema = z.object({
  criterion: z.string().min(1),
  passed: z.boolean(),
  evidence: z.string().optional(),
});

export const StudioResultReportSchema = z.object({
  taskId: z.string().min(1),
  status: z.enum(["succeeded", "failed", "blocked"]),
  summary: z.string(),
  artifacts: z.array(StudioArtifactSchema),
  acceptance: z.array(StudioAcceptanceCheckSchema),
  notes: z.string().optional(),
});

export const TaskRecordStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "rework_requested",
  "failed",
  "timed_out",
  "exhausted",
]);

/** One dispatch attempt: when it ran, what feedback drove it, and what it produced. */
export const TaskAttemptSchema = z.object({
  attempt: z.number().int().min(1),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  feedback: z.string().optional(),
  summary: z.string().optional(),
  artifacts: z.array(StudioArtifactSchema).optional(),
});

export const TaskRecordSchema = z.object({
  taskId: z.string().min(1),
  workOrder: WorkOrderSchema,
  parentAgentId: z.string().min(1),
  workerAgentId: z.string().min(1),
  workspaceId: z.string().nullable(),
  cwd: z.string().min(1),
  attempt: z.number().int().min(1),
  status: TaskRecordStatusSchema,
  /** The stop-loss window armed for the current attempt; `deadlineAt` is null once it ends. */
  timeoutMs: z.number().int().positive(),
  deadlineAt: z.string().nullable(),
  lastReport: StudioResultReportSchema.nullable(),
  history: z.array(TaskAttemptSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** The `<cwd>/.studio/task.json` document: project-wide defaults plus every task record. */
export const StudioProjectStateSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().nullable(),
  canvasWidth: z.number().int().positive(),
  canvasHeight: z.number().int().positive(),
  fps: z.number().int().positive(),
  totalDurationMs: z.number().int().positive().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  tasks: z.record(z.string(), TaskRecordSchema),
});

export type WorkOrder = z.infer<typeof WorkOrderSchema>;
export type WorkOrderDraft = z.infer<typeof WorkOrderDraftSchema>;
export type StudioArtifact = z.infer<typeof StudioArtifactSchema>;
export type StudioAcceptanceCheck = z.infer<typeof StudioAcceptanceCheckSchema>;
export type StudioResultReport = z.infer<typeof StudioResultReportSchema>;
export type TaskRecordStatus = z.infer<typeof TaskRecordStatusSchema>;
export type TaskAttempt = z.infer<typeof TaskAttemptSchema>;
export type TaskRecord = z.infer<typeof TaskRecordSchema>;
export type StudioProjectState = z.infer<typeof StudioProjectStateSchema>;
