import { toErrorMessage } from "@/utils/error-messages";

// The text of a row that is written on Save: what the host holds, what the input shows, and how many
// times the input has had to be rewritten. These functions are the only way it changes.

export interface TextDraft {
  hostValue: string;
  text: string;
  revision: number;
  edited: boolean;
}

export function openTextDraft(hostValue: string): TextDraft {
  return { hostValue, text: hostValue, revision: 0, edited: false };
}

export function typeText(draft: TextDraft, text: string, saving = false): TextDraft {
  return { ...draft, text, edited: saving || text.trim() !== draft.hostValue };
}

/** A new host value replaces the input's text unless the user has an edit of their own in it. */
export function followHostValue(draft: TextDraft, hostValue: string): TextDraft {
  const unedited = !draft.edited || draft.text.trim() === hostValue;
  if (!unedited) return { ...draft, hostValue };
  return { hostValue, text: hostValue, edited: false, revision: draft.revision + 1 };
}

/** A secret never comes back from the host, so saving it empties the input it was typed in. */
export function finishSecretSave(draft: TextDraft, saved: string): TextDraft {
  if (draft.text.trim() !== saved) return draft;
  return { ...draft, text: "", edited: false, revision: draft.revision + 1 };
}

// A draft can outlive the row displaying it. The owner of the edit also owns its write.
export interface FieldEdit<T> {
  draft?: TextDraft;
  pending?: { target: T };
  error?: string;
}

export type UpdateEdit<T> = (change: (current: FieldEdit<T>) => FieldEdit<T>) => void;

export async function writeEdit<T>(
  update: UpdateEdit<T>,
  target: T,
  draft: TextDraft | undefined,
  run: () => Promise<void>,
  secret = false,
) {
  const pending = { target };
  update(() => ({ draft, pending }));
  try {
    await run();
    update((current) => {
      if (current.pending !== pending) return current;
      if (secret && current.draft && draft)
        return { draft: finishSecretSave(current.draft, draft.text.trim()) };
      return { draft: current.draft };
    });
  } catch (error) {
    update((current) => {
      if (current.pending !== pending) return current;
      const latest = current.draft;
      return { draft: latest && typeText(latest, latest.text), error: toErrorMessage(error) };
    });
  }
}
