import { CODE_HIGHLIGHT_ROLES, type CodeHighlightRole } from './codeHighlightRoles';
import type { Spec } from './NativeCodeHighlighter';

/** A colored run of the code, in UTF-16 offsets. Text between spans is plain. */
export interface CodeHighlightSpan {
  from: number;
  to: number;
  role: CodeHighlightRole;
}

/**
 * The highlighter compiled into the app. Spans come in order and apart. Both
 * highlight methods give `null` for a language without a compiled grammar, or
 * for code over 1 MiB.
 */
export interface CodeHighlighter {
  /** Blocks the JavaScript thread. For code blocks and diffs. */
  highlight(code: string, language: string): Iterable<CodeHighlightSpan> | null;
  /** Parses off the JavaScript thread. For whole source files. */
  highlightOffThread(
    code: string,
    language: string
  ): Promise<Iterable<CodeHighlightSpan> | null>;
  isLanguageSupported(language: string): boolean;
}

// The module answers with flat `[start, end, role]` triplets. They are read as
// the caller iterates, so a long file is not turned into objects in one go.
function* spansOf(triplets: number[]): Generator<CodeHighlightSpan> {
  for (let index = 0; index < triplets.length; index += 3) {
    const role = CODE_HIGHLIGHT_ROLES[triplets[index + 2]!];
    if (role) {
      yield { from: triplets[index]!, to: triplets[index + 1]!, role };
    }
  }
}

export function createCodeHighlighter(native: Spec): CodeHighlighter {
  const read = (triplets: number[] | null) =>
    triplets ? spansOf(triplets) : null;

  return {
    highlight: (code, language) => read(native.highlightCode(code, language)),
    highlightOffThread: (code, language) =>
      native.highlightSource(code, language).then(read),
    isLanguageSupported: (language) => native.isLanguageSupported(language),
  };
}
