import {
  compareMatchScores,
  type MatchScore,
  scoreMatch,
  tokenizeQuery,
} from "@getpaseo/protocol/search/text-match";

type CommandAutocompleteSource = "provider" | "plugin" | "client";

interface CommandAutocompleteEntry {
  source: CommandAutocompleteSource;
  command: {
    name: string;
    aliases?: readonly string[];
    kind?: string;
  };
}

export type SlashCommandPosition = "start" | "inline";

export interface SlashCommandRange {
  start: number;
  end: number;
  query: string;
  position: SlashCommandPosition;
}

interface FindActiveSlashCommandInput {
  text: string;
  cursorIndex: number;
}

interface ApplySlashCommandReplacementInput {
  text: string;
  command: SlashCommandRange;
  commandName: string;
}

interface ScoredCommandAutocompleteEntry<TEntry> {
  entry: TEntry;
  tier: number;
  offset: number;
  spread: number;
}

const EMPTY_MATCH_OPTIONS = {};
const WHITESPACE_CHAR_RE = /\s/;

function bestTokenScoreForCommand(
  token: string,
  name: string,
  aliases: readonly string[] | undefined,
): MatchScore | null {
  let best = scoreMatch(token, name, EMPTY_MATCH_OPTIONS);
  if (best?.tier === 0) return best;
  if (aliases) {
    for (let i = 0; i < aliases.length; i += 1) {
      const score = scoreMatch(token, aliases[i]!, EMPTY_MATCH_OPTIONS);
      if (!score) continue;
      if (score.tier === 0) return score;
      if (!best || compareMatchScores(score, best) < 0) {
        best = score;
      }
    }
  }
  return best;
}

// The list renders reversed above the input with the first entry selected. Paseo's own actions
// run at once (`/exit` archives), so an empty query never selects one: they sort farthest from
// the input, and with nothing else to list the menu waits for a search.
function partitionEmptyQueryEntries<TEntry extends CommandAutocompleteEntry>(
  entries: readonly TEntry[],
): TEntry[] {
  const providerEntries: TEntry[] = [];
  const pluginEntries: TEntry[] = [];
  const clientEntries: TEntry[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.source === "provider") {
      providerEntries.push(entry);
    } else if (entry.source === "plugin") {
      pluginEntries.push(entry);
    } else {
      clientEntries.push(entry);
    }
  }
  if (providerEntries.length === 0 && pluginEntries.length === 0) return [];
  if (pluginEntries.length === 0 && clientEntries.length === 0) return providerEntries;
  if (providerEntries.length === 0 && clientEntries.length === 0) return pluginEntries;
  return providerEntries.concat(pluginEntries, clientEntries);
}

export function filterAndRankCommandAutocompleteEntries<TEntry extends CommandAutocompleteEntry>(
  entries: readonly TEntry[],
  query: string,
): TEntry[] {
  const trimmedQuery = query.trim();
  if (trimmedQuery.length === 0) {
    return partitionEmptyQueryEntries(entries);
  }

  const tokens = tokenizeQuery(trimmedQuery);
  const scoredEntries: ScoredCommandAutocompleteEntry<TEntry>[] = [];

  if (tokens.length === 1) {
    const token = tokens[0]!;
    const tokenLength = token.length;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const score = bestTokenScoreForCommand(token, entry.command.name, entry.command.aliases);
      if (score) {
        scoredEntries.push({
          entry,
          tier: score.tier,
          offset: score.offset,
          spread: score.spread ?? tokenLength,
        });
      }
    }
  } else {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      let tier = 0;
      let offset = 0;
      let spread = 0;
      let matched = true;
      for (let t = 0; t < tokens.length; t += 1) {
        const token = tokens[t]!;
        const score = bestTokenScoreForCommand(token, entry.command.name, entry.command.aliases);
        if (!score) {
          matched = false;
          break;
        }
        tier += score.tier;
        offset += score.offset;
        spread += score.spread ?? token.length;
      }
      if (matched) {
        scoredEntries.push({ entry, tier, offset, spread });
      }
    }
  }

  if (scoredEntries.length === 0) return [];
  if (scoredEntries.length === 1) return [scoredEntries[0]!.entry];

  scoredEntries.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.offset !== b.offset) return a.offset - b.offset;
    if (a.spread !== b.spread) return a.spread - b.spread;
    return a.entry.command.name.localeCompare(b.entry.command.name);
  });

  const result: TEntry[] = [];
  for (let i = 0; i < scoredEntries.length; i += 1) {
    result.push(scoredEntries[i]!.entry);
  }
  return result;
}

export function filterInlineSkillCommandEntries<TEntry extends CommandAutocompleteEntry>(
  entries: readonly TEntry[],
): TEntry[] {
  return entries.filter((entry) => entry.source === "provider" && entry.command.kind === "skill");
}

export function findActiveSlashCommand(
  input: FindActiveSlashCommandInput,
): SlashCommandRange | null {
  const { text } = input;
  const clampedCursor = Math.max(0, Math.min(input.cursorIndex, text.length));

  for (let i = clampedCursor - 1; i >= 0; i -= 1) {
    const code = text.charCodeAt(i);
    if (code <= 32) {
      if (code === 32 || (code >= 9 && code <= 13)) return null;
    } else if (code === 47) {
      // '/'
      if (i > 0) {
        const prev = text.charCodeAt(i - 1);
        if (
          prev <= 127
            ? prev !== 32 && (prev < 9 || prev > 13)
            : !WHITESPACE_CHAR_RE.test(text[i - 1]!)
        ) {
          return null;
        }
      }
      return {
        start: i,
        end: clampedCursor,
        query: text.slice(i + 1, clampedCursor),
        position: i === 0 ? "start" : "inline",
      };
    } else if (code === 34 || code === 39) {
      // '"' or "'"
      return null;
    } else if (code > 127 && WHITESPACE_CHAR_RE.test(text[i]!)) {
      return null;
    }
  }

  return null;
}

export function applySlashCommandReplacement(input: ApplySlashCommandReplacementInput): string {
  const before = input.text.slice(0, input.command.start);
  const after = input.text.slice(input.command.end);
  const replacement = `${before}/${input.commandName}${after}`;
  return input.command.end === input.text.length ? `${replacement} ` : replacement;
}
