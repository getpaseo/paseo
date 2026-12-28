import { Extension } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import type { Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";

// Undo steps follow what the user did, the way a native text field groups them: a run of typing is
// one step, a run of deleting is another, and every paste, cut and programmatic replacement is a
// step of its own. History still splits a run after a pause or a jump to another place.

export type EditKind = "typing" | "deleting" | "pasting" | "cutting" | "replacing";

const EDIT_KIND_META = "paseoEditKind";

/** Names what a transaction does when its steps alone cannot tell. */
export function markEdit(transaction: Transaction, kind: EditKind): Transaction {
  return transaction.setMeta(EDIT_KIND_META, kind);
}

function editKindOf(transaction: Transaction): EditKind {
  const marked: EditKind | undefined = transaction.getMeta(EDIT_KIND_META);
  if (marked) return marked;
  const uiEvent: string | undefined = transaction.getMeta("uiEvent");
  if (uiEvent === "paste" || uiEvent === "drop") return "pasting";
  if (uiEvent === "cut") return "cutting";
  const inserts = transaction.steps.some(
    (step) => step instanceof ReplaceStep && step.slice.content.size > 0,
  );
  return inserts ? "typing" : "deleting";
}

function standsAlone(kind: EditKind): boolean {
  return kind === "pasting" || kind === "cutting" || kind === "replacing";
}

interface EditGroupingStorage {
  lastKind: EditKind | null;
}

export const EditGrouping = Extension.create<object, EditGroupingStorage>({
  name: "paseoEditGrouping",

  addStorage() {
    return { lastKind: null };
  },

  dispatchTransaction({ transaction, next }) {
    if (transaction.docChanged && transaction.getMeta("addToHistory") !== false) {
      const kind = editKindOf(transaction);
      const { lastKind } = this.storage;
      if (kind !== lastKind || standsAlone(kind)) closeHistory(transaction);
      this.storage.lastKind = standsAlone(kind) ? null : kind;
    }
    next(transaction);
  },
});
