import type {
  ProviderMetric,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type { FreehandHistoryEntry, FreehandSessionState } from "./wire.js";

export function formatToolDetail(
  name: string,
  args: Record<string, unknown> | undefined,
  output: string | undefined,
): ProviderToolCallDetail {
  if (name === "bash") {
    const command = typeof args?.command === "string" ? args.command : "";
    return {
      type: "shell",
      command,
      ...(output !== undefined ? { output } : {}),
    };
  }
  return {
    type: "unknown",
    input: args ? (JSON.parse(JSON.stringify(args)) as Record<string, never>) : null,
    output: output ?? null,
  };
}

function toolHistoryItem(id: string, entry: FreehandHistoryEntry): ProviderTimelineItem {
  const name = entry.name ?? "bash";
  const detail = formatToolDetail(name, entry.args, entry.output);
  if (!entry.done) {
    return { type: "tool_call", id, callId: id, name, status: "running", error: null, detail };
  }
  if (entry.ok === false) {
    return {
      type: "tool_call",
      id,
      callId: id,
      name,
      status: "failed",
      error: entry.status || "Command failed",
      detail,
    };
  }
  return { type: "tool_call", id, callId: id, name, status: "completed", error: null, detail };
}

function historyEntryToTimelineItem(
  entry: FreehandHistoryEntry,
  index: number,
): ProviderTimelineItem | null {
  const id = `fh:hist:${index}`;
  switch (entry.type) {
    case "user":
      if (typeof entry.text !== "string") return null;
      return {
        type: "user_message",
        id,
        text: entry.text,
        ...(typeof entry.n === "number" && entry.n > 0 ? { revertToken: { n: entry.n } } : {}),
      };
    case "thought":
      return typeof entry.text === "string" && entry.text
        ? { type: "reasoning", id, text: entry.text }
        : null;
    case "assistant":
      return typeof entry.text === "string" && entry.text
        ? { type: "assistant_message", id, text: entry.text }
        : null;
    case "tool":
      return toolHistoryItem(id, entry);
    case "compaction":
      return { type: "compaction", id, status: "completed", trigger: "auto" };
    case "context_edit":
      return entry.note ? { type: "notification", id, level: "info", message: entry.note } : null;
    case "finish":
      return entry.summary ? { type: "assistant_message", id, text: entry.summary } : null;
    default:
      return null;
  }
}

export function historyToTimelineItems(
  entries: readonly FreehandHistoryEntry[],
): ProviderTimelineItem[] {
  const items: ProviderTimelineItem[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const item = historyEntryToTimelineItem(entries[index]!, index);
    if (item) items.push(item);
  }
  return items;
}

function contextTone(pct: number): "default" | "warning" | "danger" {
  if (pct >= 90) return "danger";
  if (pct >= 75) return "warning";
  return "default";
}

export function stateToMetrics(state: FreehandSessionState): ProviderMetric[] {
  const metrics: ProviderMetric[] = [];
  if (
    typeof state.context_tokens === "number" &&
    typeof state.context_window === "number" &&
    state.context_window > 0
  ) {
    const pct = Math.round((state.context_tokens / state.context_window) * 100);
    metrics.push({
      label: "Context",
      value: `${Math.round(state.context_tokens / 1000)}k / ${Math.round(state.context_window / 1000)}k (${pct}%)`,
      tone: contextTone(pct),
    });
  }
  if (state.cost && state.cost.trim()) {
    metrics.push({
      label: "Cost",
      value: state.cost.trim(),
      tone: "default",
    });
  }
  return metrics;
}
