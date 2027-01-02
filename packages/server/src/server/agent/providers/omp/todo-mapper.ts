import type { AgentTimelineItem } from "../../agent-sdk-types.js";
import type {
  OmpSessionState,
  OmpTodoItem,
  OmpTodoPhase,
  OmpTodoReminderEvent,
} from "./rpc-types.js";
import type { OmpToolResult } from "./tool-call-detail.js";

export function isOmpTodoPhaseArray(value: unknown): value is OmpTodoPhase[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    if (!isOmpTodoPhase(value[i])) {
      return false;
    }
  }
  return true;
}

function isOmpTodoPhase(value: unknown): value is OmpTodoPhase {
  return isRecord(value) && typeof value.name === "string" && isOmpTodoItemArray(value.tasks);
}

function isOmpTodoItemArray(value: unknown): value is OmpTodoItem[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    if (!isOmpTodoItem(value[i])) {
      return false;
    }
  }
  return true;
}

function isOmpTodoItem(value: unknown): value is OmpTodoItem {
  if (!isRecord(value) || typeof value.content !== "string") {
    return false;
  }
  const status = value.status;
  if (
    status !== "pending" &&
    status !== "in_progress" &&
    status !== "completed" &&
    status !== "abandoned" &&
    status !== "blocked"
  ) {
    return false;
  }
  return value.blocker === undefined || typeof value.blocker === "string";
}

function isOmpTodoReminderEvent(value: unknown): value is OmpTodoReminderEvent {
  return isRecord(value) && value.type === "todo_reminder" && isOmpTodoItemArray(value.todos);
}

export function mapOmpTodoToolResult(result: OmpToolResult): AgentTimelineItem | null {
  const details = resultDetails(result);
  const phases = details?.phases;
  return isOmpTodoPhaseArray(phases) ? mapOmpTodoPhases(phases) : null;
}

export function mapOmpTodoReminderEvent(event: unknown): AgentTimelineItem | null {
  return isOmpTodoReminderEvent(event) ? mapOmpTodoItems(event.todos) : null;
}

export function mapOmpTodoState(state: OmpSessionState): AgentTimelineItem[] {
  const phases = state.todoPhases;
  if (!isOmpTodoPhaseArray(phases)) {
    return [];
  }
  const item = mapOmpTodoPhases(phases);
  return item ? [item] : [];
}

export function mapOmpTodoPhases(phases: readonly OmpTodoPhase[]): AgentTimelineItem | null {
  let hasAnyTask = false;
  const items: {
    text: string;
    status: "completed" | "in_progress" | "pending";
    completed: boolean;
  }[] = [];
  for (let i = 0; i < phases.length; i++) {
    const tasks = phases[i]!.tasks;
    if (tasks.length > 0) {
      hasAnyTask = true;
    }
    for (let j = 0; j < tasks.length; j++) {
      const item = tasks[j]!;
      if (item.status === "abandoned") continue;
      items.push({
        text:
          item.status === "blocked"
            ? `${item.content} (${item.blocker ? `blocked: ${item.blocker}` : "blocked"})`
            : item.content,
        status: normalizeOmpTodoStatus(item.status),
        completed: item.status === "completed",
      });
    }
  }
  if (!hasAnyTask) {
    return null;
  }
  return { type: "todo", items };
}

function mapOmpTodoItems(items: readonly OmpTodoItem[]): AgentTimelineItem | null {
  if (items.length === 0) {
    return null;
  }
  const mapped: {
    text: string;
    status: "completed" | "in_progress" | "pending";
    completed: boolean;
  }[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item.status === "abandoned") continue;
    mapped.push({
      text:
        item.status === "blocked"
          ? `${item.content} (${item.blocker ? `blocked: ${item.blocker}` : "blocked"})`
          : item.content,
      status: normalizeOmpTodoStatus(item.status),
      completed: item.status === "completed",
    });
  }
  return { type: "todo", items: mapped };
}

function normalizeOmpTodoStatus(status: OmpTodoItem["status"]) {
  if (status === "completed") return "completed" as const;
  if (status === "in_progress") return "in_progress" as const;
  return "pending" as const;
}

function resultDetails(result: OmpToolResult): Record<string, unknown> | null {
  if (typeof result === "string" || result === null) {
    return null;
  }
  return isRecord(result.details) ? result.details : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
