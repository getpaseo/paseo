import { effectiveScheduleArchiveOnFinish } from "@getpaseo/protocol/schedule/types";
import { inspectId, type InspectRow, type OutputSchema } from "../../output/index.js";
import { formatCadence, formatTarget, type ScheduleRow } from "./shared.js";
import type { ScheduleRecord, ScheduleRunRecord } from "./types.js";

export const scheduleSchema: OutputSchema<ScheduleRow> = {
  idField: "id",
  columns: [
    { header: "ID", field: "id", width: 10 },
    { header: "NAME", field: "name", width: 20 },
    { header: "CADENCE", field: "cadence", width: 20 },
    { header: "TARGET", field: "target", width: 20 },
    { header: "STATUS", field: "status", width: 12 },
    { header: "NEXT RUN", field: "nextRunAt", width: 24 },
  ],
};

export function createScheduleInspectSchema(record: ScheduleRecord): OutputSchema<InspectRow> {
  return {
    idField: inspectId,
    columns: [
      { header: "KEY", field: "key", width: 18 },
      { header: "VALUE", field: "value", width: 80 },
    ],
    serialize: () => record,
  };
}

export interface ScheduleLogRow {
  id: string;
  status: string;
  startedAt: string;
  agentId: string | null;
  output: string | null;
  error: string | null;
}

export const scheduleLogSchema: OutputSchema<ScheduleLogRow> = {
  idField: "id",
  columns: [
    { header: "RUN ID", field: "id", width: 14 },
    { header: "STATUS", field: "status", width: 12 },
    { header: "STARTED", field: "startedAt", width: 24 },
    { header: "AGENT", field: "agentId", width: 12 },
    { header: "OUTPUT", field: "output", width: 40 },
    { header: "ERROR", field: "error", width: 40 },
  ],
};

export function toScheduleLogRow(run: ScheduleRunRecord): ScheduleLogRow {
  return {
    id: run.id,
    status: run.status,
    startedAt: run.startedAt,
    agentId: run.agentId ? run.agentId.slice(0, 7) : null,
    output: run.output,
    error: run.error,
  };
}

export function createScheduleInspectRows(schedule: ScheduleRecord): InspectRow[] {
  return [
    { key: "Id", value: schedule.id, isId: true },
    { key: "Name", value: schedule.name ?? "null" },
    { key: "Prompt", value: schedule.prompt },
    {
      key: "Cadence",
      value:
        schedule.cadence.type === "cron"
          ? formatCadence(schedule.cadence)
          : `every:${schedule.cadence.everyMs}ms`,
    },
    { key: "Target", value: formatTarget(schedule.target) },
    ...(schedule.target.type === "new-agent"
      ? [
          {
            key: "ArchiveOnFinish",
            value: `${effectiveScheduleArchiveOnFinish(schedule.target.config)}`,
          },
          ...(schedule.target.config.workspaceId
            ? [{ key: "WorkspaceId", value: schedule.target.config.workspaceId }]
            : []),
        ]
      : []),
    { key: "Status", value: schedule.status },
    { key: "CreatedAt", value: schedule.createdAt },
    { key: "UpdatedAt", value: schedule.updatedAt },
    { key: "NextRunAt", value: schedule.nextRunAt ?? "null" },
    { key: "LastRunAt", value: schedule.lastRunAt ?? "null" },
    { key: "PausedAt", value: schedule.pausedAt ?? "null" },
    { key: "ExpiresAt", value: schedule.expiresAt ?? "null" },
    { key: "MaxRuns", value: schedule.maxRuns == null ? "null" : `${schedule.maxRuns}` },
    { key: "RunCount", value: `${schedule.runs.length}` },
  ];
}
