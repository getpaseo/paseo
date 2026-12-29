import { filterShortcutHelpSections, type ShortcutSection } from "@/core-actions";
import type { ShortcutOs } from "@/utils/format-shortcut";

export interface ShortcutSearch {
  query: string;
  /** The bindings the query found when it was typed. */
  foundBindingIds: ReadonlySet<string>;
}

export const NO_SHORTCUT_SEARCH: ShortcutSearch = { query: "", foundBindingIds: new Set() };

interface SearchInput {
  sections: readonly ShortcutSection[];
  query: string;
  shortcutOs: ShortcutOs;
}

function findBindingIds(input: SearchInput): Set<string> {
  return new Set(
    filterShortcutHelpSections(input).flatMap((section) =>
      section.rows.map((row) => row.binding.id),
    ),
  );
}

export function searchShortcuts(input: SearchInput): ShortcutSearch {
  return { query: input.query, foundBindingIds: findBindingIds(input) };
}

/**
 * The sections a search leaves on the page. A row the query found stays until the query changes,
 * so rebinding, clearing or resetting it never takes it out from under the user.
 */
export function visibleShortcutSections({
  sections,
  search,
  shortcutOs,
}: {
  sections: readonly ShortcutSection[];
  search: ShortcutSearch;
  shortcutOs: ShortcutOs;
}): ShortcutSection[] {
  const matching = findBindingIds({ sections, query: search.query, shortcutOs });
  return sections.flatMap((section) => {
    const rows = section.rows.filter(
      ({ binding }) => matching.has(binding.id) || search.foundBindingIds.has(binding.id),
    );
    return rows.length > 0 ? [{ ...section, rows }] : [];
  });
}
