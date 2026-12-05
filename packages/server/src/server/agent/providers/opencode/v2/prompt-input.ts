import type { AgentPromptInput, AgentSlashCommand } from "../../../agent-sdk-types.js";
import { renderPromptAttachmentAsText } from "../../../prompt-attachments.js";

export interface OpenCodeSkillMention {
  start: number;
  end: number;
  text: string;
}

export interface OpenCodeSkillAttachment {
  id: string;
  mention?: OpenCodeSkillMention;
}

export type PreparedOpenCodePrompt =
  | { kind: "compact" }
  | { kind: "command"; name: string; text: string; files: Array<{ uri: string }> }
  | {
      kind: "prompt";
      text: string;
      files: Array<{ uri: string }>;
      skills?: OpenCodeSkillAttachment[];
    };

interface PromptSegment {
  text: string;
  isUserText: boolean;
}

interface MatchedSegment {
  text: string;
  hasOtherProse: boolean;
  mentions: Array<{ id: string; start: number; end: number; text: string }>;
}

const LEADING_SLASH_COMMAND = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/;
const SLASH_TOKEN = /(^|\s)\/([^\s]+)/g;
const TRAILING_PUNCTUATION = /[.,!?;:)\]}]+$/;

function splitPrompt(prompt: AgentPromptInput): {
  segments: PromptSegment[];
  files: Array<{ uri: string }>;
} {
  if (typeof prompt === "string") {
    return { segments: [{ text: prompt, isUserText: true }], files: [] };
  }
  const segments: PromptSegment[] = [];
  const files: Array<{ uri: string }> = [];
  for (const part of prompt) {
    if (part.type === "image") {
      files.push({ uri: `data:${part.mimeType};base64,${part.data}` });
    } else if (part.type === "text") {
      segments.push({
        text: part.text,
        isUserText: !("mimeType" in part) && !("contextKind" in part),
      });
    } else {
      segments.push({ text: renderPromptAttachmentAsText(part), isUserText: false });
    }
  }
  return { segments, files };
}

function joinSegments(segments: readonly PromptSegment[]): string {
  return segments.map((segment) => segment.text).join("\n");
}

function hasSlashCandidate(segments: readonly PromptSegment[]): boolean {
  for (const segment of segments) {
    if (!segment.isUserText || !segment.text.includes("/")) continue;
    SLASH_TOKEN.lastIndex = 0;
    for (
      let match = SLASH_TOKEN.exec(segment.text);
      match !== null;
      match = SLASH_TOKEN.exec(segment.text)
    ) {
      const rawToken = match[2] ?? "";
      // Multi-segment tokens such as `/docs/api.md` are file paths, never slash names.
      if (rawToken.includes("/")) continue;
      if (rawToken.replace(TRAILING_PUNCTUATION, "").length > 0) return true;
    }
  }
  return false;
}

function matchSkillToken(
  rawToken: string,
  skillIds: ReadonlySet<string>,
): { id: string; trailing: string } | null {
  if (rawToken.includes("/")) return null;
  if (skillIds.has(rawToken)) return { id: rawToken, trailing: "" };
  const stripped = rawToken.replace(TRAILING_PUNCTUATION, "");
  if (stripped.length > 0 && stripped.length < rawToken.length && skillIds.has(stripped)) {
    return { id: stripped, trailing: rawToken.slice(stripped.length) };
  }
  return null;
}

function rewriteUserSegment(text: string, skillIds: ReadonlySet<string>): MatchedSegment {
  let rewritten = "";
  let outsideMatches = "";
  let cursor = 0;
  const mentions: MatchedSegment["mentions"] = [];

  SLASH_TOKEN.lastIndex = 0;
  for (let match = SLASH_TOKEN.exec(text); match !== null; match = SLASH_TOKEN.exec(text)) {
    const prefix = match[1] ?? "";
    const rawToken = match[2] ?? "";
    const resolved = matchSkillToken(rawToken, skillIds);
    if (!resolved) continue;

    const tokenStart = match.index + prefix.length;
    const tokenEnd = match.index + match[0].length;
    const before = text.slice(cursor, tokenStart);
    rewritten += before;
    outsideMatches += before;

    const mentionText = `@${resolved.id}`;
    const mentionStart = rewritten.length;
    rewritten += mentionText;
    const mentionEnd = rewritten.length;
    rewritten += resolved.trailing;
    outsideMatches += resolved.trailing;

    mentions.push({ id: resolved.id, start: mentionStart, end: mentionEnd, text: mentionText });
    cursor = tokenEnd;
  }

  const tail = text.slice(cursor);
  rewritten += tail;
  outsideMatches += tail;

  return {
    text: rewritten,
    hasOtherProse: outsideMatches.trim().length > 0,
    mentions,
  };
}

function fallbackSkillPromptText(ids: readonly string[]): string {
  if (ids.length === 1) return `Use the ${ids[0]} skill.`;
  return `Use the ${ids.join(", ")} skills.`;
}

type RewrittenSegment = PromptSegment & { mentions?: MatchedSegment["mentions"] };

function buildFallbackSkillPrompt(
  rewrittenSegments: readonly RewrittenSegment[],
  files: Array<{ uri: string }>,
): PreparedOpenCodePrompt {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const segment of rewrittenSegments) {
    for (const mention of segment.mentions ?? []) {
      if (seen.has(mention.id)) continue;
      seen.add(mention.id);
      uniqueIds.push(mention.id);
    }
  }
  let fallbackInserted = false;
  const outputParts: string[] = [];
  for (const segment of rewrittenSegments) {
    if (!segment.isUserText) {
      outputParts.push(segment.text);
    } else if (!fallbackInserted) {
      outputParts.push(fallbackSkillPromptText(uniqueIds));
      fallbackInserted = true;
    }
  }
  return {
    kind: "prompt",
    text: outputParts.join("\n"),
    files,
    skills: uniqueIds.map((id) => ({ id })),
  };
}

function buildMentionedSkillPrompt(
  rewrittenSegments: readonly RewrittenSegment[],
  files: Array<{ uri: string }>,
): PreparedOpenCodePrompt {
  const skills: OpenCodeSkillAttachment[] = [];
  const seen = new Set<string>();
  const outputParts: string[] = [];
  let offset = 0;

  for (const segment of rewrittenSegments) {
    if (outputParts.length > 0) offset += 1;
    for (const mention of segment.mentions ?? []) {
      if (seen.has(mention.id)) continue;
      seen.add(mention.id);
      skills.push({
        id: mention.id,
        mention: {
          start: offset + mention.start,
          end: offset + mention.end,
          text: mention.text,
        },
      });
    }
    outputParts.push(segment.text);
    offset += segment.text.length;
  }

  return {
    kind: "prompt",
    text: outputParts.join("\n"),
    files,
    skills,
  };
}

function resolveLeadingCommand(
  leading: RegExpMatchArray | null,
  available: readonly AgentSlashCommand[],
  segments: readonly PromptSegment[],
  files: Array<{ uri: string }>,
): PreparedOpenCodePrompt | null {
  if (!leading) return null;
  const selected = available.find((item) => item.name === leading[1]);
  if (!selected || selected.kind === "skill") return null;
  const args = leading[2]?.trim() ?? "";
  const attachmentText = segments
    .filter((segment) => !segment.isUserText && segment.text.length > 0)
    .map((segment) => segment.text);
  const commandText = [args, ...attachmentText].filter((part) => part.length > 0).join("\n");
  return { kind: "command", name: selected.name, text: commandText, files };
}

export async function prepareOpenCodePrompt(
  prompt: AgentPromptInput,
  loadCommands: () => Promise<readonly AgentSlashCommand[]>,
): Promise<PreparedOpenCodePrompt> {
  const { segments, files } = splitPrompt(prompt);
  const userText = segments
    .filter((segment) => segment.isUserText)
    .map((segment) => segment.text)
    .join("\n")
    .trim();

  const leading = userText.match(LEADING_SLASH_COMMAND);
  if (leading?.[1] === "compact" || leading?.[1] === "summarize") {
    return { kind: "compact" };
  }

  if (!hasSlashCandidate(segments)) {
    return { kind: "prompt", text: joinSegments(segments), files };
  }

  const available = await loadCommands();
  const command = resolveLeadingCommand(leading, available, segments, files);
  if (command) return command;

  const skillIds = new Set(
    available.filter((item) => item.kind === "skill").map((item) => item.name),
  );
  if (skillIds.size === 0) {
    return { kind: "prompt", text: joinSegments(segments), files };
  }

  const rewrittenSegments: RewrittenSegment[] = [];
  let matchedAnySkill = false;
  let hasUserProse = false;

  for (const segment of segments) {
    if (!segment.isUserText) {
      rewrittenSegments.push(segment);
      continue;
    }
    const result = rewriteUserSegment(segment.text, skillIds);
    if (result.mentions.length > 0) matchedAnySkill = true;
    if (result.hasOtherProse) hasUserProse = true;
    rewrittenSegments.push({ text: result.text, isUserText: true, mentions: result.mentions });
  }

  if (!matchedAnySkill) {
    return { kind: "prompt", text: joinSegments(segments), files };
  }

  return hasUserProse
    ? buildMentionedSkillPrompt(rewrittenSegments, files)
    : buildFallbackSkillPrompt(rewrittenSegments, files);
}
