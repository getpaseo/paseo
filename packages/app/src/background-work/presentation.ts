export function backgroundWorkText(
  item: { description: string | null; command?: string },
  kind: string,
): { title: string; command: string | null } {
  const title = item.description ?? item.command ?? kind;
  return { title, command: item.command && item.command !== title ? item.command : null };
}

/**
 * The pill's mark. A running turn shows running; counted background work with no turn shows
 * waiting. Heartbeats are not counted, so an idle agent that only has heartbeats shows no mark:
 * the agent is not waiting on them and can be talked to between ticks.
 */
export function backgroundWorkPillBucket(input: {
  turnRunning: boolean;
  waiting: boolean;
}): "running" | "waiting" | null {
  if (input.turnRunning) return "running";
  return input.waiting ? "waiting" : null;
}

/** Heartbeats are scheduled prompts, not running work, so their rows show no elapsed time. */
export function isScheduledBackgroundWork(item: { kind: string }): boolean {
  return item.kind === "heartbeat";
}
