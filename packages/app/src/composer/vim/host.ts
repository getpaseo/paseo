import type { ComposerVimController, ComposerVimEditor } from "./types";

/** Native text inputs cannot cancel key presses, so vim editing exists on web and desktop only. */
export function createComposerVim(_editor: ComposerVimEditor): ComposerVimController | null {
  return null;
}
