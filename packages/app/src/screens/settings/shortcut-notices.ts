import type { ActionRegistry } from "@/actions";
import type { ShortcutSection } from "@/core-actions";
import type { CaptureCheck, KeybindingConflict, KeybindingRegistry } from "@/keyboard";

/** What a row says about its keys beyond showing them. */
export type ShortcutNotice =
  | { kind: "refused" }
  | { kind: "collision"; actionLabels: readonly string[] };

/** The name of an action in a notice: its Settings row's label, else its registered title. */
export function actionLabeler(
  sections: readonly ShortcutSection[],
  actions: Pick<ActionRegistry, "getAction">,
): (actionId: string) => string {
  const rowLabels = new Map<string, string>();
  for (const section of sections) {
    for (const row of section.rows) {
      if (!rowLabels.has(row.binding.actionId)) rowLabels.set(row.binding.actionId, row.label);
    }
  }
  return (actionId) => rowLabels.get(actionId) ?? actions.getAction(actionId)?.title ?? actionId;
}

/** The notice for the other actions `conflicts` involves; `null` when there are none. */
export function collisionNoticeFor(
  conflicts: readonly KeybindingConflict[],
  actionId: string,
  labelForAction: (actionId: string) => string,
): ShortcutNotice | null {
  const actionLabels = [
    ...new Set(
      conflicts
        .map((conflict) => conflict.conflictingBinding.actionId)
        .filter((other) => other !== actionId)
        .map(labelForAction),
    ),
  ];
  return actionLabels.length > 0 ? { kind: "collision", actionLabels } : null;
}

/** The collision notice each binding's row shows for the bindings as they stand, by binding id. */
export function collisionNoticesFor(
  registry: Pick<KeybindingRegistry, "getConflicts">,
  options: { mac: boolean; desktop: boolean },
  labelForAction: (actionId: string) => string,
): ReadonlyMap<string, ShortcutNotice> {
  // A pair names both bindings, so each binding hears about the other.
  const conflictsByBinding = new Map<string, KeybindingConflict[]>();
  function add(bindingId: string, conflict: KeybindingConflict): void {
    conflictsByBinding.set(bindingId, [...(conflictsByBinding.get(bindingId) ?? []), conflict]);
  }
  for (const conflict of registry.getConflicts(options)) {
    add(conflict.binding.id, conflict);
    add(conflict.conflictingBinding.id, {
      ...conflict,
      binding: conflict.conflictingBinding,
      conflictingBinding: conflict.binding,
    });
  }
  const notices = new Map<string, ShortcutNotice>();
  for (const [bindingId, conflicts] of conflictsByBinding) {
    const notice = collisionNoticeFor(conflicts, conflicts[0].binding.actionId, labelForAction);
    if (notice !== null) notices.set(bindingId, notice);
  }
  return notices;
}

/** What the row being captured says about the keys pressed so far. */
export function captureNoticeFor(
  check: CaptureCheck,
  actionId: string,
  labelForAction: (actionId: string) => string,
): ShortcutNotice | null {
  return check.canFire
    ? collisionNoticeFor(check.conflicts, actionId, labelForAction)
    : { kind: "refused" };
}
