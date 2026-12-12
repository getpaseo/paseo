import type { ToolCallTimelineItem } from "../../agent-sdk-types.js";

/**
 * Codex's `clock.sleep` tool surfaces as a `sleep` thread item with only `id` and `durationMs`.
 * The item carries no status, so the caller says whether Codex has finished it: a live
 * `item/started`, or a history row without a completion time, is still sleeping.
 */
export function mapCodexSleepItem(
  item: Record<string, unknown>,
  options?: { inFlight?: boolean },
): ToolCallTimelineItem | null {
  if (typeof item.id !== "string" || item.id.length === 0) {
    return null;
  }
  const duration = readSleepDuration(item.durationMs);
  const inFlight = options?.inFlight === true;
  const verb = inFlight ? "Sleeping" : "Slept";
  return {
    type: "tool_call",
    callId: item.id,
    name: "sleep",
    status: inFlight ? "running" : "completed",
    error: null,
    detail: {
      type: "plain_text",
      // The label is the row's summary; the text is what opening the row shows.
      ...(duration ? { label: duration } : {}),
      text: duration ? `${verb} for ${duration}` : verb,
    },
  };
}

function readSleepDuration(durationMs: unknown): string | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  return formatSleepDuration(durationMs);
}

function formatSleepDuration(durationMs: number): string {
  const totalSeconds = Math.floor(durationMs / 1000);
  if (totalSeconds < 1) {
    return "<1s";
  }
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${seconds}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}
