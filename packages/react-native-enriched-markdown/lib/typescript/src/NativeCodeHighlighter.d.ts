import { type TurboModule } from 'react-native';
/**
 * The tree-sitter highlighter behind fenced code blocks, for JavaScript callers
 * on iOS and Android.
 *
 * Both highlight methods return flat `[start, end, role]` triplets: UTF-16
 * offsets into `code` and an index into `CODE_HIGHLIGHT_ROLES`, ascending and
 * non-overlapping. Uncolored text has no triplet. They return `null` when the
 * language has no compiled grammar or the code is over 1 MiB.
 */
export interface Spec extends TurboModule {
    /** Blocks the JavaScript thread. For code blocks and diffs. */
    highlightCode(code: string, language: string): Array<number> | null;
    /** Parses off the JavaScript thread. For whole source files. */
    highlightSource(code: string, language: string): Promise<Array<number> | null>;
    isLanguageSupported(language: string): boolean;
}
declare const _default: Spec;
export default _default;
//# sourceMappingURL=NativeCodeHighlighter.d.ts.map