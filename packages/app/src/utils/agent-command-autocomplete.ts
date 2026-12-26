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
    // The list renders reversed above the input with the first entry selected. Paseo's own actions
    // run at once (`/exit` archives), so an empty query never selects one: they sort farthest from
    // the input, and with nothing else to list the menu waits for a search.
    const clientEntries = entries.filter((entry) => entry.source === "client");
    if (clientEntries.length === entries.length) return [];
    return [
      ...entries.filter((entry) => entry.source === "provider"),
      ...entries.filter((entry) => entry.source === "plugin"),
      ...clientEntries,
    ];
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
    return a.entry.command.name.localeCompare(b.entry.command.name);
  });

  return scoredEntries.map((scored) => scored.entry);
}

export function filterInlineSkillCommandEntries<TEntry extends CommandAutocompleteEntry>(
  entries: readonly TEntry[],
): TEntry[] {
  return entries.filter((entry) => entry.source === "provider" && entry.command.kind === "skill");
}
