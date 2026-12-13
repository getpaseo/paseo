import type { QuestionFormKeysInput } from "./question-form-card-core";

/**
 * Keys for the question form. Native takes none: a focused text control types a key before the
 * app sees it, so digits and typing would land in the composer as well (docs/keyboard-shortcuts.md).
 */
export function useQuestionFormKeys(_input: QuestionFormKeysInput): void {}
