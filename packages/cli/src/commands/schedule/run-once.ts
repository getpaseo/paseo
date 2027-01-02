import type { Command } from "commander";
import { setTimeout as delay } from "node:timers/promises";
import type { SingleResult } from "../../output/index.js";
import { scheduleSchema } from "./schema.js";
import {
  connectScheduleClient,
  requireNewAgentSchedule,
  toScheduleCommandError,
  toScheduleRow,
  type ScheduleCommandOptions,
  type ScheduleRow,
} from "./shared.js";
import type { ScheduleDaemonClient, ScheduleRecord } from "./types.js";

const RUN_POLL_INTERVAL_MS = 1_000;

export async function runRunOnceCommand(
  id: string,
  options: ScheduleCommandOptions,
  _command: Command,
): Promise<SingleResult<ScheduleRow>> {
  const { client } = await connectScheduleClient(options.daemonTarget);
  try {
    await requireNewAgentSchedule(client, id);
    const schedule = client.scheduleStartSupported()
      ? await startAndWait(client, id)
      : await runOnLegacyDaemon(client, id);
    return {
      type: "single",
      data: toScheduleRow(schedule),
      schema: scheduleSchema,
    };
  } catch (error) {
    throw toScheduleCommandError("SCHEDULE_RUN_ONCE_FAILED", "run schedule once", error);
  } finally {
    await client.close().catch(() => {});
  }
}

// The start reply arrives as soon as the daemon records the run, so the result is
// followed by polling the run instead of one long request that can time out mid-run.
async function startAndWait(client: ScheduleDaemonClient, id: string): Promise<ScheduleRecord> {
  const started = await client.scheduleStart({ id });
  if (started.error || !started.runId) {
    throw new Error(started.error ?? `Failed to start schedule once: ${id}`);
  }
  const runId = started.runId;
  for (;;) {
    const logs = await client.scheduleLogs({ id, runId });
    if (logs.error) {
      throw new Error(logs.error);
    }
    const run = logs.runs.find((entry) => entry.id === runId);
    if (!run) {
      throw new Error(`Run ${runId} is not recorded on schedule ${id}`);
    }
    if (run.status !== "running") {
      break;
    }
    await delay(RUN_POLL_INTERVAL_MS);
  }
  const inspected = await client.scheduleInspect({ id });
  if (inspected.error || !inspected.schedule) {
    throw new Error(inspected.error ?? `Failed to inspect schedule once: ${id}`);
  }
  return inspected.schedule;
}

// COMPAT(scheduleStart): daemons before the feature reply to run-once only after the run finishes.
async function runOnLegacyDaemon(
  client: ScheduleDaemonClient,
  id: string,
): Promise<ScheduleRecord> {
  const payload = await client.scheduleRunOnce({ id });
  if (payload.error || !payload.schedule) {
    throw new Error(payload.error ?? `Failed to run schedule once: ${id}`);
  }
  return payload.schedule;
}
