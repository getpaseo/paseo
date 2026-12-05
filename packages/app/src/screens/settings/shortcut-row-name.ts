import type { ShortcutRow } from "@/core-actions";
import { chordStringToShortcutKeys } from "@/keyboard/shortcut-string";
import { formatShortcut, type ShortcutOs } from "@/utils/format-shortcut";

/** How many rows each action has, by action id. */
export function rowCountByAction(rows: readonly ShortcutRow[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.binding.actionId, (counts.get(row.binding.actionId) ?? 0) + 1);
  }
  return counts;
}

/**
 * What a row's menu button is called to a screen reader. An action with
 * several rows names each by its keys, or by its default keys while it has none.
 */
export function menuNameFor(
  row: ShortcutRow,
  counts: ReadonlyMap<string, number>,
  os: ShortcutOs,
): string {
  if ((counts.get(row.binding.actionId) ?? 0) < 2) return row.label;
  const chord = row.chord ?? chordStringToShortcutKeys(row.binding.defaultCombo);
  const keys = chord.map((combo) => formatShortcut(combo, os)).join(" ");
  return keys.length > 0 ? `${row.label} (${keys})` : row.label;
}
