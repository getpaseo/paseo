import type { PluginServerContext } from "@getpaseo/plugin/server";

/**
 * Calls every `paseo.schedules` method and reports each outcome. Runs unchanged in a test and
 * inside a server plugin, so every plugin context is held to the same calls. It deletes the
 * schedule it creates; when creating is refused it aims the rest at `scheduleId`.
 */
export async function probeScheduleAccess(
  paseo: Pick<PluginServerContext["paseo"], "schedules">,
  input: { scheduleId: string; agentId: string },
) {
  let { scheduleId } = input;
  async function outcome(call: () => Promise<unknown>): Promise<string> {
    try {
      await call();
      return "ok";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return {
    list: await outcome(() => paseo.schedules.list()),
    create: await outcome(async () => {
      const created = await paseo.schedules.create({
        prompt: "Probe",
        cadence: { type: "cron", expression: "0 0 1 1 *" },
        target: { type: "agent", agentId: input.agentId },
      });
      scheduleId = created.id;
    }),
    inspect: await outcome(() => paseo.schedules.inspect(scheduleId)),
    logs: await outcome(() => paseo.schedules.logs(scheduleId)),
    update: await outcome(() => paseo.schedules.update(scheduleId, { name: "probed" })),
    pause: await outcome(() => paseo.schedules.pause(scheduleId)),
    resume: await outcome(() => paseo.schedules.resume(scheduleId)),
    runOnce: await outcome(() => paseo.schedules.runOnce(scheduleId)),
    delete: await outcome(() => paseo.schedules.delete(scheduleId)),
  };
}
