import type { AgentPromptContentBlock, AgentPromptInput } from "../../agent-sdk-types.js";

export interface CodexSkillDescriptor {
  name: string;
  path: string;
}

export interface CodexSkillPromptBlock {
  type: "skill";
  name: string;
  path: string;
}

export type CodexPromptContentBlock = AgentPromptContentBlock | CodexSkillPromptBlock;
export type CodexPromptInput = string | CodexPromptContentBlock[];

export interface ResolvedCodexSkillMentions {
  skills: CodexSkillPromptBlock[];
  prompt: CodexPromptInput;
}

// Match a whitespace- or start-delimited `/token` across the full non-whitespace token so a
// trailing path segment like `/docs/api.md` or extension like `/docs.md` never matches `/docs`.
const SLASH_TOKEN_PATTERN = /(^|\s)\/(\S+)/g;
const TRAILING_BOUNDARY_PUNCTUATION_PATTERN = /[.,!?;:)\]}]+$/;
const DISALLOWED_CANDIDATE_CHARS_PATTERN = /[/"']/;

function isUserTextBlock(block: AgentPromptContentBlock): block is { type: "text"; text: string } {
  return block.type === "text" && !("contextKind" in block) && !("mimeType" in block);
}

function parseSlashMentionToken(rawToken: string): { name: string; trailing: string } | null {
  const trailingMatch = TRAILING_BOUNDARY_PUNCTUATION_PATTERN.exec(rawToken);
  const name = trailingMatch ? rawToken.slice(0, trailingMatch.index) : rawToken;
  const trailing = trailingMatch ? trailingMatch[0] : "";
  if (name.length === 0 || DISALLOWED_CANDIDATE_CHARS_PATTERN.test(name)) {
    return null;
  }
  return { name, trailing };
}

function textHasSlashMentionCandidate(text: string): boolean {
  if (!text.includes("/")) {
    return false;
  }
  for (const match of text.matchAll(SLASH_TOKEN_PATTERN)) {
    const rawToken = match[2];
    if (rawToken && parseSlashMentionToken(rawToken)) {
      return true;
    }
  }
  return false;
}

export function hasCodexSkillMentionCandidate(prompt: AgentPromptInput): boolean {
  if (typeof prompt === "string") {
    return textHasSlashMentionCandidate(prompt);
  }
  return prompt.some((block) => isUserTextBlock(block) && textHasSlashMentionCandidate(block.text));
}

export function resolveCodexSkillMentions(
  prompt: AgentPromptInput,
  skills: ReadonlyArray<CodexSkillDescriptor>,
): ResolvedCodexSkillMentions {
  if (skills.length === 0 || !hasCodexSkillMentionCandidate(prompt)) {
    return { skills: [], prompt };
  }

  const skillsByName = new Map<string, CodexSkillDescriptor>();
  for (const skill of skills) {
    if (!skillsByName.has(skill.name)) {
      skillsByName.set(skill.name, skill);
    }
  }

  const mentioned = new Map<string, CodexSkillPromptBlock>();
  const rewriteUserText = (text: string): string => {
    if (!text.includes("/")) {
      return text;
    }
    return text.replace(SLASH_TOKEN_PATTERN, (fullMatch, prefix: string, rawToken: string) => {
      const parsed = parseSlashMentionToken(rawToken);
      if (!parsed) {
        return fullMatch;
      }
      const skill = skillsByName.get(parsed.name);
      if (!skill) {
        return fullMatch;
      }
      if (!mentioned.has(skill.name)) {
        mentioned.set(skill.name, {
          type: "skill",
          name: skill.name,
          path: skill.path,
        });
      }
      return `${prefix}$${skill.name}${parsed.trailing}`;
    });
  };

  if (typeof prompt === "string") {
    const rewrittenText = rewriteUserText(prompt);
    if (mentioned.size === 0) {
      return { skills: [], prompt };
    }
    const skillBlocks = Array.from(mentioned.values());
    return {
      skills: skillBlocks,
      prompt: [...skillBlocks, { type: "text", text: rewrittenText }],
    };
  }

  const rewrittenBlocks = prompt.map((block): AgentPromptContentBlock => {
    if (!isUserTextBlock(block)) {
      return block;
    }
    const rewrittenText = rewriteUserText(block.text);
    return rewrittenText === block.text ? block : { ...block, text: rewrittenText };
  });

  if (mentioned.size === 0) {
    return { skills: [], prompt };
  }

  const skillBlocks = Array.from(mentioned.values());
  return {
    skills: skillBlocks,
    prompt: [...skillBlocks, ...rewrittenBlocks],
  };
}
