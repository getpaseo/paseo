import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/** A planner step that calls tools. */
export interface PlannerRecord {
  step_index: number;
  type: "PLANNER_RESPONSE";
  status: "DONE";
  tool_calls: { name: string; args: Record<string, unknown> }[];
}

/** The output of the oldest tool call still waiting for one. */
export interface ToolResultRecord {
  step_index: number;
  type: "GENERIC";
  status: "DONE";
  content: string;
}

export function transcriptPath(appDataDir: string, conversationId: string): string {
  return path.join(
    appDataDir,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

export function transcriptText(records: readonly object[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

/** Writes a conversation's transcript, replacing it or appending to it, and returns its path. */
export async function writeTranscript(
  appDataDir: string,
  conversationId: string,
  records: readonly object[],
  mode: "replace" | "append" = "replace",
): Promise<string> {
  const filePath = transcriptPath(appDataDir, conversationId);
  await mkdir(path.dirname(filePath), { recursive: true });
  if (mode === "append") await appendFile(filePath, transcriptText(records), "utf8");
  else await writeFile(filePath, transcriptText(records), "utf8");
  return filePath;
}

/** The planner call and its "Created the following subagent" result that follows it. */
export function invokeSubagentRecords(
  stepIndex: number,
  conversationId: string,
): [invoke: PlannerRecord, created: ToolResultRecord] {
  return [
    {
      step_index: stepIndex,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "invoke_subagent", args: { Role: `"${conversationId}"`, Prompt: '"Work"' } },
      ],
    },
    {
      step_index: stepIndex + 1,
      type: "GENERIC",
      status: "DONE",
      content: `Created At: 2026-12-04T05:00:00Z\nCreated the following subagent:\n{"conversationId":"${conversationId}"}\n`,
    },
  ];
}

export const QUOTA_EXHAUSTED_ERROR =
  "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits.";

export function pendingReadFileRecord(stepIndex: number, filePath = "/quota.txt"): PlannerRecord {
  return {
    step_index: stepIndex,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(filePath) } }],
  };
}

export function subagentErrorNoticeRecord(
  stepIndex: number,
  childId: string,
  error: string,
  options?: {
    timestamp?: string;
    sender?: string;
    label?: string;
  },
): { step_index: number; type: "SYSTEM_MESSAGE"; status: "DONE"; content: string } {
  const timestamp = options?.timestamp ?? "2026-12-04T05:00:01Z";
  const sender = options?.sender ?? "system";
  const label = options?.label ?? "Backend Rust Auditor (research)";
  return {
    step_index: stepIndex,
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${timestamp} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=The subagent ${label} with id "${childId}" encountered an error and has either stopped or failed to start execution: ${error}\n</SYSTEM_MESSAGE>`,
  };
}

export function allSubagentsStoppedNoticeRecord(
  stepIndex: number,
  reason: string,
  options?: {
    timestamp?: string;
    sender?: string;
  },
): {
  step_index: number;
  source: "SYSTEM";
  type: "SYSTEM_MESSAGE";
  status: "DONE";
  created_at: string;
  content: string;
} {
  const timestamp = options?.timestamp ?? "2026-12-23T06:41:39Z";
  const sender = options?.sender ?? "system";
  return {
    step_index: stepIndex,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: timestamp,
    content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=${timestamp} sender=${sender} priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to ${reason}. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.\n</SYSTEM_MESSAGE>`,
  };
}

export function killSubagentRecords(
  stepIndex: number,
  conversationId: string,
): [kill: PlannerRecord, result: ToolResultRecord] {
  return [
    {
      step_index: stepIndex,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "manage_subagents", args: { Action: "kill", ConversationIds: [conversationId] } },
      ],
    },
    { step_index: stepIndex + 1, type: "GENERIC", status: "DONE", content: "Killed" },
  ];
}

/**
 * A subagent that was killed after it had spawned its own child, then a sibling that is still
 * alive. Waking the sibling after the nested child proves the nested wake already ran, because
 * wakes run in order.
 */
export async function writeKilledOwnerHistory(
  appDataDir: string,
  rootConversationId: string,
): Promise<void> {
  await writeTranscript(appDataDir, rootConversationId, [
    ...invokeSubagentRecords(0, "owner-a"),
    ...killSubagentRecords(2, "owner-a"),
    ...invokeSubagentRecords(4, "sibling-c"),
  ]);
  await writeTranscript(appDataDir, "owner-a", invokeSubagentRecords(0, "nested-b"));
  await writeTranscript(appDataDir, "nested-b", []);
  await writeTranscript(appDataDir, "sibling-c", []);
}

export const SAME_POLL_REPLY = "Same poll";

export interface LateTranscriptWrites {
  afterClosed: string;
  appends: Array<{ transcript: string; text: string }>;
}

/**
 * Writes made the moment `owner-a` closes, before the poll that was already running reaches
 * `owner-a`: the nested child `owner-a` spawns, and a reply on the later owner `sibling-s`.
 * `sibling-s` is read after `owner-a` in the same pass, so its reply showing up proves the pass
 * already went past the closed owner.
 */
export function lateNestedChildOfKilledOwner(appDataDir: string): LateTranscriptWrites {
  return {
    afterClosed: "owner-a",
    appends: [
      {
        transcript: transcriptPath(appDataDir, "owner-a"),
        text: transcriptText(invokeSubagentRecords(0, "nested-b")),
      },
      {
        transcript: transcriptPath(appDataDir, "sibling-s"),
        text: transcriptText([
          { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: SAME_POLL_REPLY },
        ]),
      },
    ],
  };
}
