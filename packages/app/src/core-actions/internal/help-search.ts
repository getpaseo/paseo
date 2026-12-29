import type { ShortcutSection } from "./sections";
import { formatShortcut, type ShortcutKey, type ShortcutOs } from "@/utils/format-shortcut";

/**
 * Each platform's modifiers in the one order search spells them, with the names a user may type.
 * Shift is last, so "cmd k" does not find ⇧⌘K.
 */
const MODIFIERS: Record<ShortcutOs, readonly { key: ShortcutKey; names: readonly string[] }[]> = {
  mac: [
    { key: "mod", names: ["cmd", "command"] },
    { key: "meta", names: ["cmd", "command"] },
    { key: "ctrl", names: ["ctrl"] },
    { key: "alt", names: ["alt", "option"] },
    { key: "shift", names: ["shift"] },
  ],
  "non-mac": [
    { key: "mod", names: ["ctrl", "control"] },
    { key: "ctrl", names: ["ctrl", "control"] },
    { key: "meta", names: ["win", "windows"] },
    { key: "alt", names: ["alt"] },
    { key: "shift", names: ["shift"] },
  ],
};

/** Defaults store Cmd before Shift and recorded shortcuts store it after, so neither order counts. */
function orderModifiers(
  parts: readonly string[],
  rankOf: (part: string) => number,
): readonly string[] {
  const modifiers = parts.filter((part) => rankOf(part) >= 0);
  const keys = parts.filter((part) => rankOf(part) < 0);
  return [...modifiers.sort((a, b) => rankOf(a) - rankOf(b)), ...keys];
}

function orderComboModifiers(
  combo: readonly ShortcutKey[],
  shortcutOs: ShortcutOs,
): readonly ShortcutKey[] {
  return orderModifiers(combo, (key) =>
    MODIFIERS[shortcutOs].findIndex((modifier) => modifier.key === key),
  );
}

/** A typed combo such as "shift+cmd+k", spelled the way the search text spells it. */
function orderQueryModifiers(query: string, shortcutOs: ShortcutOs): string {
  const words = query.split(/[\s+]+/).filter(Boolean);
  return orderModifiers(words, (word) =>
    MODIFIERS[shortcutOs].findIndex((modifier) => modifier.names.includes(word)),
  ).join(" ");
}

/**
 * Alternative spellings for one ordered combo, so searching "cmd k" and "command+k"
 * both find ⌘K. The modifier a user types rarely matches the token the binding
 * stores, and never matches the symbol the badge renders.
 */
function comboAliases(keys: readonly ShortcutKey[], shortcutOs: ShortcutOs): string {
  const aliases = keys.map(
    (key) => MODIFIERS[shortcutOs].find((modifier) => modifier.key === key)?.names ?? [key],
  );
  const combinations = aliases.reduce<string[][]>(
    (prefixes, choices) =>
      prefixes.flatMap((prefix) => choices.map((choice) => [...prefix, choice])),
    [[]],
  );
  return combinations
    .flatMap((combination) => [combination.join(" "), combination.join("+")])
    .join(" ");
}

/**
 * Search text for one row's keys. Built per combo and joined, never over a
 * flattened chord: the alias expansion is combinatorial, so flattening a
 * multi-step chord into one key list both explodes the combination count and
 * invents aliases for combos the user never has to press together.
 */
export function shortcutSearchText(chord: ShortcutKey[][], shortcutOs: ShortcutOs): string {
  return chord
    .flatMap((combo) => {
      const ordered = orderComboModifiers(combo, shortcutOs);
      return [
        ordered.join(" "),
        formatShortcut(combo, shortcutOs),
        comboAliases(ordered, shortcutOs),
      ];
    })
    .join(" ");
}

/**
 * The cheat sheet's sections narrowed to a query, matching on the row's label,
 * its note, and every spelling of the keys that actually fire it. A section
 * whose own title matches keeps all of its rows.
 */
export function filterShortcutHelpSections({
  sections,
  query,
  shortcutOs,
  keepBindingIds,
}: {
  sections: readonly ShortcutSection[];
  query: string;
  shortcutOs: ShortcutOs;
  /** Rows that stay whether or not they match. */
  keepBindingIds?: ReadonlySet<string>;
}): ShortcutSection[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return [...sections];
  const comboQuery = orderQueryModifiers(normalizedQuery, shortcutOs);

  return sections.flatMap((section) => {
    if (section.title.toLocaleLowerCase().includes(normalizedQuery)) {
      return [section];
    }

    const rows = section.rows.filter((row) => {
      if (keepBindingIds?.has(row.binding.id)) return true;
      const keysText = row.chord
        ? shortcutSearchText(row.chord, shortcutOs).toLocaleLowerCase()
        : "";
      const searchText = [row.label, row.note, keysText]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase();
      return (
        searchText.includes(normalizedQuery) || (comboQuery !== "" && keysText.includes(comboQuery))
      );
    });

    return rows.length > 0 ? [{ ...section, rows }] : [];
  });
}
