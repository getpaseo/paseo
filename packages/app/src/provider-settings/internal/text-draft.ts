// The text of a row that is written on Save: what the host holds, what the input shows, and when the
// input has to be rewritten. These functions are the only way it changes.

export interface TextDraft {
  hostValue: string;
  text: string;
  /** The user has text of their own here, which a new host value must not replace. */
  edited: boolean;
  /** The host value that last filled the input. */
  filledFrom: string;
  /** How many saved secrets have emptied the input. */
  emptied: number;
}

export function openTextDraft(hostValue: string): TextDraft {
  return { hostValue, text: hostValue, edited: false, filledFrom: hostValue, emptied: 0 };
}

/** Changes when the input has to be rewritten with the draft's text. */
export function readInputKey(draft: TextDraft): string {
  return `${draft.emptied}:${draft.filledFrom}`;
}

/**
 * Typing the host's own value is an undo, except while a write is out: the host is about to hold
 * something else, so the same text is then a change.
 */
export function typeText(draft: TextDraft, text: string, writing = false): TextDraft {
  return { ...draft, text, edited: writing || text.trim() !== draft.hostValue };
}

/** A new host value replaces the input's text unless the user has an edit of their own in it. */
export function followHostValue(draft: TextDraft, hostValue: string): TextDraft {
  if (draft.hostValue === hostValue) return draft;
  const unedited = !draft.edited || draft.text.trim() === hostValue;
  if (!unedited) return { ...draft, hostValue };
  return { ...draft, hostValue, text: hostValue, edited: false, filledFrom: hostValue };
}

/** A secret never comes back from the host, so saving it empties the input it was typed in. */
export function finishSecretSave(draft: TextDraft, saved: string): TextDraft {
  if (draft.text.trim() !== saved) return draft;
  return { ...draft, text: "", edited: false, emptied: draft.emptied + 1 };
}
