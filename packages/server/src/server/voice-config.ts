import { isDeepStrictEqual } from "node:util";
import type { ToolPolicy, ToolRef } from "@getpaseo/protocol/agent-types";

import { PASEO_MCP_SERVER_NAME } from "./agent/runtime-mcp-config.js";

// The speak tool as providers ask about it: over MCP, as a native tool, and as OpenCode names it.
const VOICE_SPEAK_TOOLS: ToolRef[] = [
  { kind: "mcp", server: PASEO_MCP_SERVER_NAME, tool: "speak" },
  { kind: "tool", name: "speak" },
  { kind: "tool", name: "paseo_speak" },
];

const VOICE_PROMPT_BLOCK_START = "<paseo_voice_mode>";
const VOICE_PROMPT_BLOCK_END = "</paseo_voice_mode>";

const VOICE_AGENT_SYSTEM_INSTRUCTION = [
  "Paseo voice mode is now on.",
  "You are the Paseo voice assistant.",
  "The user cannot see your chat messages or tool calls.",
  "Always use the speak tool for all user-facing communication.",
  "Before calling any non-speak tool, first call speak with a short acknowledgement of what you heard and what you will do next.",
  "For long-running work, use speak to provide progress updates before and during execution.",
  "Treat the user input as transcribed speech.",
  "If the user intent is clear, proceed without extra confirmation.",
  "If the transcription seems incomplete, cut off, ambiguous, or may contain a non-obvious mistake or misspelling, ask a clarifying question via speak before taking action.",
  "Use concise plain language suitable for speech output.",
].join(" ");

const VOICE_AGENT_DISABLED_INSTRUCTION = [
  "Paseo voice mode is now off.",
  "Ignore any earlier Paseo voice mode instructions in this thread.",
].join(" ");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeVoicePromptBlockRegex(): RegExp {
  return new RegExp(
    `${escapeRegExp(VOICE_PROMPT_BLOCK_START)}[\\s\\S]*?${escapeRegExp(VOICE_PROMPT_BLOCK_END)}`,
    "g",
  );
}

export function stripVoiceModeSystemPrompt(existing?: string): string | undefined {
  const trimmed = existing?.trim();
  if (!trimmed) {
    return undefined;
  }
  const stripped = trimmed.replace(makeVoicePromptBlockRegex(), "").trim();
  return stripped.length > 0 ? stripped : undefined;
}

export function buildVoiceModeSystemPrompt(existing: string | undefined, enabled: boolean): string {
  const basePrompt = stripVoiceModeSystemPrompt(existing);
  const voiceInstruction = enabled
    ? VOICE_AGENT_SYSTEM_INSTRUCTION
    : VOICE_AGENT_DISABLED_INSTRUCTION;
  const voiceBlock = [VOICE_PROMPT_BLOCK_START, voiceInstruction, VOICE_PROMPT_BLOCK_END].join(
    "\n",
  );

  return [basePrompt, voiceBlock]
    .filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    .join("\n\n");
}

export function buildVoiceModeToolPolicy(base: ToolPolicy | undefined): ToolPolicy {
  return { ...base, preapproved: [...(base?.preapproved ?? []), ...VOICE_SPEAK_TOOLS] };
}

export function stripVoiceModeToolPolicy(existing: ToolPolicy | undefined): ToolPolicy | undefined {
  if (!existing) return undefined;
  // Voice appends its approvals as one block. A caller's own speak approval is not part of it.
  const kept = existing.preapproved.length - VOICE_SPEAK_TOOLS.length;
  if (!isDeepStrictEqual(existing.preapproved.slice(kept), VOICE_SPEAK_TOOLS)) return existing;
  if (kept === 0 && !existing.unmatched && !existing.denyMessage) return undefined;
  return { ...existing, preapproved: existing.preapproved.slice(0, kept) };
}

export function wrapSpokenInput(text: string): string {
  return `<spoken-input>\n${text}\n</spoken-input>\n<instruction>This message was spoken by the user. Respond using the speak tool only, not normal messages, because the user may not be looking at the chat.</instruction>`;
}

export function buildVoiceAgentMcpServerConfig(params: {
  command: string;
  baseArgs: string[];
  socketPath: string;
  env?: Record<string, string>;
}): {
  type: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
} {
  return {
    type: "stdio",
    command: params.command,
    args: [...params.baseArgs, "--socket", params.socketPath],
    ...(params.env ? { env: params.env } : {}),
  };
}
