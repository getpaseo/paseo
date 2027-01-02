import type { ComposerInputMode } from "@/composer/input-mode";
import type { ComposerKeyPressEvent } from "@/composer/input/input";

export interface ResolveActivePromptSuggestionArgs {
  inputMode: ComposerInputMode;
  placeholderOverride: string | undefined;
  isAgentRunning: boolean;
  readOnly: boolean;
  suggestion: string | null | undefined;
  dismissedSuggestion: string | null;
}

/**
 * Returns the provider-suggested next prompt to render as the composer placeholder,
 * or `null` when the suggestion should stay hidden.
 */
export function resolveActivePromptSuggestion({
  inputMode,
  placeholderOverride,
  isAgentRunning,
  readOnly,
  suggestion,
  dismissedSuggestion,
}: ResolveActivePromptSuggestionArgs): string | null {
  if (inputMode !== "chat" || placeholderOverride !== undefined || isAgentRunning || readOnly) {
    return null;
  }
  const trimmed = suggestion?.trim() ?? "";
  if (trimmed.length === 0 || trimmed === dismissedSuggestion) {
    return null;
  }
  return trimmed;
}

export type PromptSuggestionKeyAction =
  | { type: "accept"; text: string }
  | { type: "dismiss"; text: string }
  | null;

/**
 * Resolves `Tab` (accept into an editable draft) and `Escape` (dismiss) when a prompt
 * suggestion is active in an empty composer.
 */
export function resolvePromptSuggestionKeyAction(
  event: ComposerKeyPressEvent,
  activeSuggestion: string | null,
): PromptSuggestionKeyAction {
  if (activeSuggestion === null || event.hasModifier || event.input.text.length > 0) {
    return null;
  }
  if (event.key === "Tab") {
    return { type: "accept", text: activeSuggestion };
  }
  if (event.key === "Escape") {
    return { type: "dismiss", text: activeSuggestion };
  }
  return null;
}
