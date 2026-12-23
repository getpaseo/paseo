// The text of a row that is written on Save: what the host holds, what the input shows, and how many
// times the input has had to be rewritten. These functions are the only way it changes.

export interface TextDraft {
  hostValue: string;
  text: string;
  revision: number;
}

export function openTextDraft(hostValue: string): TextDraft {
  return { hostValue, text: hostValue, revision: 0 };
}

export function typeText(draft: TextDraft, text: string): TextDraft {
  return { ...draft, text };
}

/** A new host value replaces the input's text unless the user has an edit of their own in it. */
export function followHostValue(draft: TextDraft, hostValue: string): TextDraft {
  const unedited = draft.text === draft.hostValue || draft.text.trim() === hostValue;
  if (!unedited) return preserveText(draft, hostValue);
  return { hostValue, text: hostValue, revision: draft.revision + 1 };
}

/** A secret never comes back from the host, so saving it empties the input it was typed in. */
export function finishSecretSave(draft: TextDraft, saved: string): TextDraft {
  if (draft.text.trim() !== saved) return draft;
  return { ...draft, text: "", revision: draft.revision + 1 };
}

export function preserveText(draft: TextDraft, hostValue: string): TextDraft {
  return { ...draft, hostValue };
}
