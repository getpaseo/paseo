import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export interface TranscriptRecord {
  step_index: number;
  type: "PLANNER_RESPONSE" | "GENERIC";
  status: "DONE";
  content?: string;
  tool_calls?: { name: string; args: Record<string, unknown> }[];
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
): [invoke: TranscriptRecord, created: TranscriptRecord] {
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

export function killSubagentRecords(
  stepIndex: number,
  conversationId: string,
): [kill: TranscriptRecord, result: TranscriptRecord] {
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
