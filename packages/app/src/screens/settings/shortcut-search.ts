import { filterShortcutHelpSections, type ShortcutSection } from "@/core-actions";
import type { ShortcutOs } from "@/utils/format-shortcut";

export interface ShortcutSearch {
  query: string;
  /** The bindings the query found when it was typed, and the ones edited since. */
  heldBindingIds: ReadonlySet<string>;
}

export const NO_SHORTCUT_SEARCH: ShortcutSearch = { query: "", heldBindingIds: new Set() };

export function searchShortcuts(input: {
  sections: readonly ShortcutSection[];
  query: string;
  shortcutOs: ShortcutOs;
}): ShortcutSearch {
  const found = filterShortcutHelpSections(input).flatMap((section) => section.rows);
  return { query: input.query, heldBindingIds: new Set(found.map((row) => row.binding.id)) };
}

/** Keeps a row the user is editing, which may be on the page only because of an earlier edit. */
export function holdShortcut(search: ShortcutSearch, bindingId: string): ShortcutSearch {
  return { ...search, heldBindingIds: new Set([...search.heldBindingIds, bindingId]) };
}

/**
 * The sections a search leaves on the page. A held row stays until the query changes, so
 * rebinding, clearing or resetting it never takes it out from under the user.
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
  return filterShortcutHelpSections({
    sections,
    query: search.query,
    shortcutOs,
    keepBindingIds: search.heldBindingIds,
  });
}
