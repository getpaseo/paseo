import type { AgentPromptInput, AgentSlashCommand } from "../../../agent-sdk-types.js";
import { refuseAudioBlock, renderPromptAttachmentAsText } from "../../../prompt-attachments.js";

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
  | {
      kind: "command";
      name: string;
      text: string;
      files: Array<{ uri: string }>;
      skills?: OpenCodeSkillAttachment[];
    }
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

interface TextPiece {
  text: string;
  isCode: boolean;
  precededByBoundary: boolean;
}

interface MatchedSegment {
  text: string;
  hasOtherProse: boolean;
  mentions: Array<{ id: string; start: number; end: number; text: string }>;
}

type RewrittenSegment = PromptSegment & { mentions?: MatchedSegment["mentions"] };

const LEADING_SLASH_COMMAND = /^\/([^\s]+)(?:\s+([\s\S]*))?$/;
const SLASH_TOKEN = /(^|\s)\/([^\s]+)/g;
const TRAILING_PUNCTUATION = /[.,!?;:)\]}]+$/;
const OPENING_FENCE = /^ {0,3}(`{3,}|~{3,})/;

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
    } else if (part.type === "audio") {
      refuseAudioBlock();
    } else {
      segments.push({ text: renderPromptAttachmentAsText(part), isUserText: false });
    }
  }
  return { segments, files };
}

function joinSegments(segments: readonly PromptSegment[]): string {
  return segments.map((segment) => segment.text).join("\n");
}

function findFenceClose(text: string, from: number, char: string, minLength: number): number {
  let cursor = from;
  while (cursor < text.length) {
    const newline = text.indexOf("\n", cursor);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(cursor, lineEnd).replace(/\r$/, "");
    const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if (closeMatch && closeMatch[1]![0] === char && closeMatch[1]!.length >= minLength) {
      return newline === -1 ? text.length : newline + 1;
    }
    if (newline === -1) return text.length;
    cursor = newline + 1;
  }
  return text.length;
}

function findInlineCodeEnd(text: string, from: number, tickCount: number): number {
  let cursor = from;
  while (cursor < text.length) {
    const tick = text.indexOf("`", cursor);
    if (tick === -1) return -1;
    let runEnd = tick + 1;
    while (runEnd < text.length && text[runEnd] === "`") runEnd += 1;
    if (runEnd - tick === tickCount) return runEnd;
    cursor = runEnd;
  }
  return -1;
}

function splitProseAndCode(text: string): TextPiece[] {
  const pieces: TextPiece[] = [];
  let proseStart = 0;
  let i = 0;

  const pushProse = (end: number) => {
    if (end <= proseStart) return;
    pieces.push({
      text: text.slice(proseStart, end),
      isCode: false,
      precededByBoundary: proseStart === 0 || /\s/.test(text[proseStart - 1]!),
    });
  };

  while (i < text.length) {
    const atLineStart = i === 0 || text[i - 1] === "\n";
    if (atLineStart) {
      const newline = text.indexOf("\n", i);
      const lineEnd = newline === -1 ? text.length : newline;
      const opening = text.slice(i, lineEnd).match(OPENING_FENCE);
      const fence = opening?.[1];
      const infoString = opening ? text.slice(i + opening[0].length, lineEnd) : "";
      if (fence && (fence[0] !== "`" || !infoString.includes("`"))) {
        pushProse(i);
        const bodyStart = newline === -1 ? text.length : newline + 1;
        const fenceEnd = findFenceClose(text, bodyStart, fence[0]!, fence.length);
        pieces.push({ text: text.slice(i, fenceEnd), isCode: true, precededByBoundary: true });
        i = fenceEnd;
        proseStart = i;
        continue;
      }
    }

    if (text[i] === "`") {
      let runEnd = i + 1;
      while (runEnd < text.length && text[runEnd] === "`") runEnd += 1;
      const closeEnd = findInlineCodeEnd(text, runEnd, runEnd - i);
      if (closeEnd !== -1) {
        pushProse(i);
        pieces.push({ text: text.slice(i, closeEnd), isCode: true, precededByBoundary: false });
        i = closeEnd;
        proseStart = i;
        continue;
      }
      i = runEnd;
      continue;
    }

    i += 1;
  }

  pushProse(text.length);
  return pieces;
}

function hasSlashCandidate(segments: readonly PromptSegment[]): boolean {
  for (const segment of segments) {
    if (!segment.isUserText || !segment.text.includes("/")) continue;
    for (const piece of splitProseAndCode(segment.text)) {
      if (piece.isCode || !piece.text.includes("/")) continue;
      SLASH_TOKEN.lastIndex = 0;
      for (
        let match = SLASH_TOKEN.exec(piece.text);
        match !== null;
        match = SLASH_TOKEN.exec(piece.text)
      ) {
        if (match.index === 0 && match[1] === "" && !piece.precededByBoundary) continue;
        const rawToken = match[2] ?? "";
        // Multi-segment tokens such as `/docs/api.md` are file paths, never slash names.
        if (rawToken.includes("/")) continue;
        if (rawToken.replace(TRAILING_PUNCTUATION, "").length > 0) return true;
      }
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
  let hasCode = false;
  const mentions: MatchedSegment["mentions"] = [];

  for (const piece of splitProseAndCode(text)) {
    if (piece.isCode) {
      rewritten += piece.text;
      hasCode = true;
      continue;
    }

    let cursor = 0;
    SLASH_TOKEN.lastIndex = 0;
    for (
      let match = SLASH_TOKEN.exec(piece.text);
      match !== null;
      match = SLASH_TOKEN.exec(piece.text)
    ) {
      const prefix = match[1] ?? "";
      if (match.index === 0 && prefix === "" && !piece.precededByBoundary) continue;
      const rawToken = match[2] ?? "";
      const resolved = matchSkillToken(rawToken, skillIds);
      if (!resolved) continue;

      const tokenStart = match.index + prefix.length;
      const tokenEnd = match.index + match[0].length;
      const before = piece.text.slice(cursor, tokenStart);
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

    const tail = piece.text.slice(cursor);
    rewritten += tail;
    outsideMatches += tail;
  }

  return {
    text: rewritten,
    hasOtherProse: hasCode || outsideMatches.trim().length > 0,
    mentions,
  };
}

function fallbackSkillPromptText(ids: readonly string[]): string {
  if (ids.length === 1) return `Use the ${ids[0]} skill.`;
  return `Use the ${ids.join(", ")} skills.`;
}

function buildFallbackSkillContent(rewrittenSegments: readonly RewrittenSegment[]): {
  text: string;
  skills: OpenCodeSkillAttachment[];
} {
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
    text: outputParts.join("\n"),
    skills: uniqueIds.map((id) => ({ id })),
  };
}

function buildMentionedSkillContent(rewrittenSegments: readonly RewrittenSegment[]): {
  text: string;
  skills: OpenCodeSkillAttachment[];
} {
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
    text: outputParts.join("\n"),
    skills,
  };
}

function resolveSkillContent(
  segments: readonly PromptSegment[],
  skillIds: ReadonlySet<string>,
  options: { allowFallback: boolean },
): { text: string; skills?: OpenCodeSkillAttachment[] } {
  if (skillIds.size === 0) {
    return { text: joinSegments(segments) };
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
    return { text: joinSegments(segments) };
  }

  if (!hasUserProse && options.allowFallback) {
    return buildFallbackSkillContent(rewrittenSegments);
  }
  return buildMentionedSkillContent(rewrittenSegments);
}

function stripLeadingCommandFromSegments(
  segments: readonly PromptSegment[],
  commandName: string,
): PromptSegment[] {
  const prefixPattern = new RegExp(
    `^\\s*/${commandName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s+)?`,
  );
  const result: PromptSegment[] = [];
  let stripped = false;
  for (const segment of segments) {
    if (!segment.isUserText || stripped) {
      if (segment.text.length > 0) result.push(segment);
      continue;
    }
    if (segment.text.trim().length === 0) continue;
    const remainder = segment.text.replace(prefixPattern, "");
    stripped = true;
    if (remainder.length > 0) result.push({ text: remainder, isUserText: true });
  }
  return result;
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

  // Only treat a leading /command or /compact as a slash command when the message starts with
  // user text. Preceding attachments (such as chat_history) keep the regular prompt path while
  // still scanning user text blocks for skill mentions.
  const leading = segments[0]?.isUserText ? userText.match(LEADING_SLASH_COMMAND) : null;
  if (leading?.[1] === "compact" || leading?.[1] === "summarize") {
    return { kind: "compact" };
  }

  if (!leading && !hasSlashCandidate(segments)) {
    return { kind: "prompt", text: joinSegments(segments), files };
  }

  const available = await loadCommands();
  const skillIds = new Set(
    available.filter((item) => item.kind === "skill").map((item) => item.name),
  );

  if (leading) {
    const selected = available.find((item) => item.name === leading[1]);
    if (selected && selected.kind !== "skill") {
      const commandSegments = stripLeadingCommandFromSegments(segments, selected.name);
      const content = resolveSkillContent(commandSegments, skillIds, { allowFallback: false });
      return {
        kind: "command",
        name: selected.name,
        text: content.text,
        files,
        ...(content.skills ? { skills: content.skills } : {}),
      };
    }
  }

  const content = resolveSkillContent(segments, skillIds, { allowFallback: true });
  return {
    kind: "prompt",
    text: content.text,
    files,
    ...(content.skills ? { skills: content.skills } : {}),
  };
}
