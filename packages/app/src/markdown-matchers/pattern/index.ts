import { joinAlternatives } from "./internal/combine";
import { type PortableAlternative, emitAlternative } from "./internal/emit";
import { parsePattern } from "./internal/parse";
import { requireFastMatching } from "./internal/speed";
import { PatternProblem } from "./internal/syntax";

/**
 * A Markdown matcher's pattern, rewritten in the regex syntax that JavaScript, ICU,
 * java.util.regex and Boost all read the same way. It needs no flags.
 */
class CompiledPattern {
  /** The pattern on its own. */
  readonly source: string;

  constructor(private readonly alternatives: readonly PortableAlternative[]) {
    this.source = joinAlternatives(alternatives);
  }

  /** The parts `combineMarkdownPatterns` regroups across matchers. */
  static alternativesOf(pattern: CompiledPattern): readonly PortableAlternative[] {
    return pattern.alternatives;
  }
}

/** Only `compileMarkdownMatcherPattern` makes one. */
export type MarkdownMatcherPattern = CompiledPattern;

export type MarkdownMatcherPatternResult =
  | { ok: true; pattern: MarkdownMatcherPattern }
  | { ok: false; problem: string };

/**
 * Accepts `pattern` when every platform can match it the way JavaScript does without the `u`
 * flag, in time linear in the text. Otherwise `problem` tells the plugin author what to change.
 */
export function compileMarkdownMatcherPattern(pattern: RegExp): MarkdownMatcherPatternResult {
  try {
    const parsed = parsePattern(pattern);
    requireFastMatching(parsed);
    return { ok: true, pattern: new CompiledPattern(parsed.map(emitAlternative)) };
  } catch (error) {
    if (error instanceof PatternProblem) {
      return { ok: false, problem: error.message };
    }
    throw error;
  }
}

/**
 * One regex source that tries `own` first, then each matcher's pattern in the order given.
 * Matchers that begin with the same lookbehind share it, which is what keeps ten of them cheap
 * on the native engines.
 */
export function combineMarkdownPatterns(
  own: string,
  matchers: readonly MarkdownMatcherPattern[],
): string {
  const alternatives = matchers.flatMap((matcher) => CompiledPattern.alternativesOf(matcher));
  if (alternatives.length === 0) {
    return own;
  }
  return `${own}|${joinAlternatives(alternatives)}`;
}
