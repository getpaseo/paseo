import {
  compareMatchScores,
  type MatchScore,
  scoreTextFields,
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

// The list renders reversed above the input with the first entry selected. Paseo's own actions
// run at once (`/exit` archives), so an empty query never selects one: they sort farthest from
// the input, and with nothing else to list the menu waits for a search.
const EMPTY_QUERY_SOURCE_ORDER: Record<CommandAutocompleteSource, number> = {
  provider: 0,
  plugin: 1,
  client: 2,
};

interface ScoredCommandAutocompleteEntry<TEntry> {
  entry: TEntry;
  score: MatchScore;
}

function scoreCommandAutocompleteEntry(
  entry: CommandAutocompleteEntry,
  query: string,
): MatchScore | null {
  return scoreTextFields(query, [entry.command.name, ...(entry.command.aliases ?? [])]);
}

export function filterAndRankCommandAutocompleteEntries<TEntry extends CommandAutocompleteEntry>(
  entries: readonly TEntry[],
  query: string,
): TEntry[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (normalizedQuery.length === 0) {
    if (entries.every((entry) => entry.source === "client")) return [];
    // Hermes has no `toSorted`.
    return [...entries].sort(
      (a, b) => EMPTY_QUERY_SOURCE_ORDER[a.source] - EMPTY_QUERY_SOURCE_ORDER[b.source],
    );
  }

  const scoredEntries: ScoredCommandAutocompleteEntry<TEntry>[] = [];
  for (const entry of entries) {
    const score = scoreCommandAutocompleteEntry(entry, normalizedQuery);
    if (score) {
      scoredEntries.push({ entry, score });
    }
  }

  scoredEntries.sort((a, b) => {
    const scoreComparison = compareMatchScores(a.score, b.score);
    if (scoreComparison !== 0) {
      return scoreComparison;
    }
    const aName = a.entry.command.name;
    const bName = b.entry.command.name;
    if (aName < bName) return -1;
    if (aName > bName) return 1;
    return 0;
  });

  return scoredEntries.map((scored) => scored.entry);
}

export function filterInlineSkillCommandEntries<TEntry extends CommandAutocompleteEntry>(
  entries: readonly TEntry[],
): TEntry[] {
  return entries.filter((entry) => entry.source === "provider" && entry.command.kind === "skill");
}
