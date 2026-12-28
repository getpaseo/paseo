import type { ShortcutRow } from "@/core-actions";
import { formatShortcut, type ShortcutOs } from "@/utils/format-shortcut";

/**
 * What each row's menu button is called to a screen reader, by row id. An
 * action with several rows numbers them and adds the keys each has now, so
 * the names stay distinct however the keys move between rows.
 */
export function menuNamesByRow(
  rows: readonly ShortcutRow[],
  os: ShortcutOs,
): ReadonlyMap<string, string> {
  const rowsByAction = new Map<string, ShortcutRow[]>();
  for (const row of rows) {
    rowsByAction.set(row.binding.actionId, [
      ...(rowsByAction.get(row.binding.actionId) ?? []),
      row,
    ]);
  }
  const names = new Map<string, string>();
  for (const siblings of rowsByAction.values()) {
    siblings.forEach((row, index) => {
      if (siblings.length < 2) {
        names.set(row.id, row.label);
        return;
      }
      const position = `${index + 1}/${siblings.length}`;
      const keys = (row.chord ?? []).map((combo) => formatShortcut(combo, os)).join(" ");
      names.set(row.id, `${row.label} (${keys ? `${position}, ${keys}` : position})`);
    });
  }
  return names;
}
