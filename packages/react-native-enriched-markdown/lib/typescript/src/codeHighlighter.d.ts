import { type CodeHighlightRole } from './codeHighlightRoles';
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
    highlightOffThread(code: string, language: string): Promise<Iterable<CodeHighlightSpan> | null>;
    isLanguageSupported(language: string): boolean;
}
export declare function createCodeHighlighter(native: Spec): CodeHighlighter;
//# sourceMappingURL=codeHighlighter.d.ts.map