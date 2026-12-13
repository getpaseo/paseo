import { useRetainedPanelActive } from "@/components/retained-panel";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { parseDigit, useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { resolveKeyboardFocusScope } from "@/keyboard/focus-scope";
import { useEnclosingPaneFocus } from "@/panels/pane-context";
import {
  questionShowsTextInput,
  type QuestionFormKeyCommand,
  type QuestionFormKeysInput,
  type QuestionFormQuestion,
} from "./question-form-card-core";

const KEYS = ["Enter", "Escape", "ArrowUp", "ArrowDown"];

/** Where a key lands: the form's own text field, or the chat around it. */
type KeyFocus = "text-field" | "chat";

/**
 * A composer holding a draft keeps every key, so a question that arrives mid-sentence never takes
 * the user's digits or Enter. Other text fields and terminals keep their keys too.
 */
function resolveKeyFocus(otherInput: EditingTextInputHandle | null): KeyFocus | null {
  if (otherInput?.isFocused()) return "text-field";
  const focused = document.activeElement;
  const scope = resolveKeyboardFocusScope({ target: focused, commandCenterOpen: false });
  if (scope === "other") return "chat";
  if (scope !== "message-input") return null;
  const editor = focused?.closest("[data-testid='message-input-root']")?.querySelector("textarea");
  return editor?.value ? null : "chat";
}

function resolveCommand(
  event: KeyboardInputEvent,
  question: QuestionFormQuestion,
  focus: KeyFocus,
): QuestionFormKeyCommand | "type" | null {
  if (event.altKey) return null;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") return resolveArrow(event, question);
  if (event.repeat) return null;
  if (event.key === "Enter") return event.shiftKey ? null : { kind: "primary" };
  if (event.metaKey || event.ctrlKey) return null;
  if (event.key === "Escape") return { kind: "dismiss" };
  return focus === "chat" ? resolveChatKey(event, question) : null;
}

function resolveArrow(
  event: KeyboardInputEvent,
  question: QuestionFormQuestion,
): QuestionFormKeyCommand | null {
  if (event.metaKey || event.ctrlKey || event.shiftKey || question.options.length === 0) {
    return null;
  }
  return { kind: "move", delta: event.key === "ArrowDown" ? 1 : -1 };
}

/** Keys a text field would type. The form takes them from the chat, never from its own field. */
function resolveChatKey(
  event: KeyboardInputEvent,
  question: QuestionFormQuestion,
): QuestionFormKeyCommand | "type" | null {
  if (event.key === " ") return { kind: "toggle" };
  const digit = parseDigit(event);
  if (digit !== null && digit <= question.options.length) {
    return { kind: "pick", optIndex: digit - 1 };
  }
  return event.key.length === 1 && questionShowsTextInput(question) ? "type" : null;
}

/**
 * Keys for the question form while it owns its chat's keys and the chat is the user's pane. It
 * sits at the bottom of the overlay layers, so a menu, dialog or the command center above it
 * receives keys first.
 */
export function useQuestionFormKeys({
  active,
  question,
  otherInputRef,
  onCommand,
}: QuestionFormKeysInput): void {
  // A chat outside any pane, such as one in a modal, counts as the one the user is on.
  const pane = useEnclosingPaneFocus();
  const panelActive = useRetainedPanelActive();
  useOverlayRegistration({
    active: active && panelActive && (pane?.isInteractive ?? true) && question !== undefined,
    layer: 0,
    keys: KEYS,
    manageFocus: false,
    onKeyDown: (event) => {
      const focus = resolveKeyFocus(otherInputRef.current);
      if (!question || !focus) return false;
      const command = resolveCommand(event, question, focus);
      if (!command) return false;
      if (command === "type") {
        // Focus moves before the browser inserts the character, so it lands in the field.
        otherInputRef.current?.focus();
        return true;
      }
      event.preventDefault();
      onCommand(command);
      return true;
    },
  });
}
