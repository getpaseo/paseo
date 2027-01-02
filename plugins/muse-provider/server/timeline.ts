import { MspConnection } from "./connection.js";
import { MuseError } from "./errors.js";
import { todoSchema, outputSchema } from "./wire.js";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { z } from "zod";
import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { patchSchema, toolArgsSchema, deltaSchema, type WireItem } from "./wire.js";

type Patch = z.infer<typeof patchSchema>;
type ToolArgs = z.infer<typeof toolArgsSchema>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalStr(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function parsePatch(value: unknown): Patch {
  if (!isPlainRecord(value) || !Array.isArray(value.files)) {
    throw new MuseError("invalidPatch", "Invalid Muse edit patch payload");
  }
  const files: Patch["files"] = [];
  for (let i = 0; i < value.files.length; i += 1) {
    const file = value.files[i];
    if (!isPlainRecord(file) || typeof file.path !== "string" || !Array.isArray(file.hunks)) {
      throw new MuseError("invalidPatch", "Invalid Muse edit patch payload");
    }
    const hunks: Patch["files"][number]["hunks"] = [];
    for (let j = 0; j < file.hunks.length; j += 1) {
      const hunk = file.hunks[j];
      if (
        !isPlainRecord(hunk) ||
        !isFiniteNum(hunk.oldStart) ||
        !isFiniteNum(hunk.oldLines) ||
        !isFiniteNum(hunk.newStart) ||
        !isFiniteNum(hunk.newLines) ||
        !Array.isArray(hunk.lines)
      ) {
        throw new MuseError("invalidPatch", "Invalid Muse edit patch payload");
      }
      for (let k = 0; k < hunk.lines.length; k += 1) {
        if (typeof hunk.lines[k] !== "string") {
          throw new MuseError("invalidPatch", "Invalid Muse edit patch payload");
        }
      }
      hunks.push({
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        lines: hunk.lines as string[],
      });
    }
    files.push({ path: file.path, hunks });
  }
  return { files };
}

function parseToolArgs(value: unknown): ToolArgs | null {
  if (
    !isPlainRecord(value) ||
    !isOptionalStr(value.objective) ||
    !isOptionalStr(value.role) ||
    !isOptionalStr(value.command) ||
    !isOptionalStr(value.path) ||
    !isOptionalStr(value.find) ||
    !isOptionalStr(value.replace) ||
    !isOptionalStr(value.content) ||
    !isOptionalStr(value.query) ||
    !isOptionalStr(value.pattern) ||
    !isOptionalStr(value.url)
  ) {
    return null;
  }
  return {
    objective: value.objective,
    role: value.role,
    command: value.command ?? "",
    path: value.path ?? "",
    find: value.find,
    replace: value.replace,
    content: value.content,
    query: value.query ?? "",
    pattern: value.pattern ?? "",
    url: value.url ?? "",
  };
}

export function unifiedDiff(content: string): string {
  const patch = parsePatch(JSON.parse(content));
  return patch.files
    .map((file) => {
      const hunks = file.hunks.map(
        (hunk) =>
          `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join("\n")}\n`,
      );
      return `--- a/${file.path}\n+++ b/${file.path}\n${hunks.join("")}`;
    })
    .join("");
}

function toolDetail(item: WireItem, patch?: string): ProviderToolCallDetail {
  const args = parseToolArgs(parseArguments(item.args));
  if (!args) return { type: "unknown", input: item.args, output: item.visibleOutput };
  switch (item.tool) {
    case "workflow":
    case "subagent_spawn":
    case "subagent_wait":
    case "subagent_read_result":
      return subAgentDetail(item, args);
    case "shell":
    case "bash":
      return {
        type: "shell",
        command: item.commandText ?? args.command,
        output: item.visibleOutput,
        exitCode: item.exitCode,
      };
    case "read_file":
      return { type: "read", filePath: args.path, content: item.visibleOutput };
    case "edit_file":
      return {
        type: "edit",
        filePath: args.path,
        oldString: args.find,
        newString: args.replace,
        unifiedDiff: patch,
      };
    case "write_file":
      return { type: "write", filePath: args.path, content: args.content };
    case "grep":
    case "glob":
    case "ls":
    case "web_search":
      return {
        type: "search",
        query: args.query || args.pattern || args.path,
        content: item.visibleOutput,
      };
    case "web_fetch":
      return { type: "fetch", url: args.url, result: item.visibleOutput };
    default:
      return { type: "unknown", input: item.args, output: item.visibleOutput };
  }
}
function subAgentDetail(
  item: WireItem,
  args: z.infer<typeof toolArgsSchema>,
): ProviderToolCallDetail {
  return {
    type: "sub_agent",
    description: item.objective ?? item.entryId ?? args.objective,
    subAgentType: item.role ?? args.role,
    childSessionId: item.childSessionId,
    log: item.message || item.visibleOutput || item.fallbackText,
  };
}

function parseArguments(args: string): unknown {
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

export function timelineItem(
  item: WireItem,
  clientMessageId?: string,
  patch?: string,
): ProviderTimelineItem {
  const id = item.itemId;
  switch (item.kind) {
    case "userMessage":
      return { type: "user_message", id, text: item.displayText ?? item.text, clientMessageId };
    case "agentMessage":
      return { type: "assistant_message", id, text: item.text };
    case "reasoning":
      return { type: "reasoning", id, text: item.summary.join("\n") };
    case "compaction":
      return {
        type: "compaction",
        id,
        status: item.status === "inProgress" ? "loading" : "completed",
        preTokens: item.tokensBefore,
      };
    case "workflow":
    case "subagent":
    case "toolCall": {
      return toolCallItem(item, patch);
    }
    default:
      return {
        type: "tool_call",
        id,
        callId: id,
        name: item.kind,
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: item.kind, text: item.fallbackText },
      };
  }
}

function toolCallItem(item: WireItem, patch?: string): ProviderTimelineItem {
  const id = item.itemId;
  const base = {
    type: "tool_call",
    id,
    callId: item.callId ?? id,
    name: item.kind === "toolCall" ? item.tool : item.kind,
    detail:
      item.kind === "subagent" || item.kind === "workflow"
        ? {
            type: "sub_agent" as const,
            subAgentType: item.role,
            description: item.objective ?? item.entryId,
            childSessionId: item.childSessionId,
            log: item.message || item.visibleOutput || item.fallbackText,
          }
        : toolDetail(item, patch),
  } as const;
  if (item.kind === "subagent" || item.kind === "workflow") {
    const outcome = subagentOutcome(item);
    if (outcome === "failed")
      return {
        ...base,
        status: outcome,
        error: item.result?.errorKind ?? item.failureReason ?? item.status,
      };
    return { ...base, status: outcome ?? "running", error: null };
  }
  if (item.status === "inProgress") return { ...base, status: "running", error: null };
  if (item.status === "cancelled") return { ...base, status: "canceled", error: null };
  if (item.status !== "completed")
    return { ...base, status: "failed", error: item.failureReason ?? item.status };
  return { ...base, status: "completed", error: null };
}

// Muse 1.4.7 leaves a finished subagent's item `inProgress`; its control status says the child is done.
export function subagentOutcome(item: WireItem): "completed" | "failed" | "canceled" | undefined {
  if (item.status === "cancelled") return "canceled";
  if (item.status !== "inProgress" && item.status !== "completed") return "failed";
  const done =
    item.status === "completed" ||
    item.controlStatus === "resultReady" ||
    item.controlStatus === "closed";
  if (!done) return undefined;
  return item.result?.errorKind ? "failed" : "completed";
}

export function appendDelta(
  previous: WireItem,
  delta: z.infer<typeof deltaSchema>,
): WireItem | null {
  if (delta.field === "text") return { ...previous, text: previous.text + delta.delta };
  if (delta.field === "output")
    return { ...previous, visibleOutput: previous.visibleOutput + delta.delta };
  const match = /^summary\.(\d+)$/.exec(delta.field);
  if (!match) return null;
  const index = Number(match[1]);
  const summary = [...previous.summary];
  summary[index] = (summary[index] ?? "") + delta.delta;
  return { ...previous, summary };
}

export class Timeline {
  private readonly items = new Map<string, WireItem>();
  constructor(
    private readonly host: MspConnection,
    private readonly nativeId: string,
    private readonly id: string,
    private readonly emit: (event: ProviderEvent) => void,
    private readonly clientMessage: (commandId: string) => string | undefined = () => undefined,
  ) {}
  async fold(item: WireItem): Promise<boolean> {
    // Reminder children are Muse housekeeping, not agent work or navigable subagents.
    if (item.kind === "reminderChild") return false;
    const previous = this.items.get(item.itemId);
    if (previous && previous.revision >= item.revision) return false;
    let patch;
    if (item.patchRef && item.status === "completed") {
      const output = await this.host.request(
        "item/readOutput",
        { sessionId: this.nativeId, itemId: item.itemId, outputRef: item.patchRef.id },
        outputSchema,
      );
      if (output.encoding !== "utf8" || !output.eof)
        throw new MuseError("invalidPatch", "Muse edit patch is not a complete UTF-8 document");
      patch = unifiedDiff(output.content);
    }
    this.items.set(item.itemId, item);
    this.emit({
      type: "timeline.item",
      sessionId: this.id,
      item: timelineItem(
        item,
        item.commandId ? this.clientMessage(item.commandId) : undefined,
        patch,
      ),
      timestamp: item.recordedAt,
    });
    return true;
  }
  delta(delta: z.infer<typeof deltaSchema>): void {
    const previous = this.items.get(delta.itemId);
    if (!previous || previous.status !== "inProgress") return;
    const item = appendDelta(previous, delta);
    if (!item) return;
    this.items.set(item.itemId, item);
    this.emit({ type: "timeline.item", sessionId: this.id, item: timelineItem(item) });
  }
}

export function todoItem(input: unknown): ProviderTimelineItem {
  const todo = todoSchema.parse(input);
  return {
    type: "todo",
    id: `todo:${todo.viewCursor}`,
    items: todo.items.map((item) => {
      let status: "pending" | "in_progress" | "completed" = "pending";
      if (item.status === "inProgress") status = "in_progress";
      else if (item.status === "completed") status = "completed";
      return {
        text: item.text,
        completed: item.status === "completed",
        status,
        activeForm: item.activeForm,
      };
    }),
  };
}
