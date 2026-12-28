import { isRecord } from "../../record.js";
import { extractTextFromToolResult } from "../../tool-call-mapper.js";
import type { PiExtension, PiExtensionToolCall, PiExtensionToolMapping } from "../contract.js";

interface NestedCall {
  name: string;
  status: string;
  args: string;
  durationMs?: number;
  error?: string;
}

const SHOWN_CALLS = 8;
const STATUS_ICONS: Record<string, string> = { running: "…", ok: "✓", error: "✗", cancelled: "⊘" };
// Pi puts this block in front of what the script returned. Rejected input comes without it.
const RESULT_HEADER = /^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n\n?/;

/**
 * Pi's `codemode` tool runs a script that calls other tools. Pi announces each nested call while
 * the script runs but saves only the script's own row, which lists the calls. The card is built
 * from that row alone, so a live chat and an imported one show the same thing.
 */
export const piCodemode: PiExtension = {
  id: "pi-codemode",
  createSession: () => ({
    mapToolCall(call) {
      if (call.toolName !== "codemode") return undefined;
      if (!isRecord(call.args) || typeof call.args.code !== "string") return undefined;
      return mapScript(call.args.code, call);
    },
  }),
};

function mapScript(code: string, call: PiExtensionToolCall): PiExtensionToolMapping {
  const calls = nestedCalls(call.result);
  const summary = calls.length > 0 ? summarizeCalls(calls) : undefined;
  const output = extractTextFromToolResult(call.result)?.replace(RESULT_HEADER, "").trimEnd();
  const failed = call.status === "failed";

  const sections = [code.trimEnd()];
  if (summary) sections.push([summary, ...callLines(calls)].join("\n"));
  if (output && !failed) sections.push(`Output:\n${output}`);
  return {
    detail: {
      type: "plain_text",
      ...(summary ? { label: summary } : {}),
      text: sections.join("\n\n"),
    },
    ...(failed ? { error: output || "Script failed" } : {}),
  };
}

function nestedCalls(result: PiExtensionToolCall["result"]): unknown[] {
  const details = result && typeof result !== "string" ? result.details : undefined;
  return isRecord(details) && Array.isArray(details.calls) ? details.calls : [];
}

function summarizeCalls(calls: unknown[]): string {
  const counts = { error: 0, cancelled: 0, running: 0 };
  for (const call of calls) {
    const status = isRecord(call) ? call.status : undefined;
    if (status === "error" || status === "cancelled" || status === "running") counts[status] += 1;
  }
  const parts = [`${formatCount(calls.length)} ${calls.length === 1 ? "call" : "calls"}`];
  if (counts.error > 0) parts.push(`${formatCount(counts.error)} failed`);
  if (counts.cancelled > 0) parts.push(`${formatCount(counts.cancelled)} cancelled`);
  if (counts.running > 0) parts.push(`${formatCount(counts.running)} running`);
  return parts.join(", ");
}

/** A loop can make tens of thousands of calls and Pi resends the list each time: format the tail. */
function callLines(calls: unknown[]): string[] {
  const shown = calls.slice(-SHOWN_CALLS);
  const earlier = calls.length - shown.length;
  const lines = shown
    .map(parseNestedCall)
    .filter((call) => call !== null)
    .map(formatCall);
  if (earlier === 0) return lines;
  return [`… ${formatCount(earlier)} earlier ${earlier === 1 ? "call" : "calls"}`, ...lines];
}

function parseNestedCall(raw: unknown): NestedCall | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || typeof raw.status !== "string") return null;
  return {
    name: raw.name,
    status: raw.status,
    args: typeof raw.args === "string" ? raw.args : "",
    ...(typeof raw.durationMs === "number" ? { durationMs: raw.durationMs } : {}),
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
  };
}

function formatCall(call: NestedCall): string {
  const invocation = `${STATUS_ICONS[call.status] ?? "•"} ${call.name} ${call.args}`;
  const parts = [oneLine(invocation)];
  if (call.durationMs !== undefined) parts.push(formatDuration(call.durationMs));
  if (call.error) parts.push(oneLine(call.error));
  return parts.join("  ");
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatCount(count: number): string {
  return count.toLocaleString("en-US");
}
