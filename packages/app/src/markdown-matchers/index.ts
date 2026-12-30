import type { MarkdownMatchers } from "@/components/markdown/renderer";
import { inPrecedenceOrder } from "./internal/precedence";
import { buildLinkVariants } from "./internal/link-variants";
import type { HostMarkdownMatcher } from "./internal/matcher";

export type { HostMarkdownMatcher } from "./internal/matcher";
export { inPrecedenceOrder } from "./internal/precedence";

/** The matcher that a match of `matchedText` belongs to, when several could claim it. */
export function findOwningMatcher<Matcher extends HostMarkdownMatcher>(
  matchers: readonly Matcher[],
  matchedText: string,
): Matcher | null {
  return firstFitting(inPrecedenceOrder(matchers), matchedText);
}

/** What `MarkdownRenderer` takes for a host's matchers. Keep the result: it holds the patterns. */
export function createMarkdownMatchers<Matcher extends HostMarkdownMatcher>(
  matchers: readonly Matcher[],
  press: (matcher: Matcher, matchedText: string, leave: () => void) => void | Promise<void>,
): MarkdownMatchers {
  const ordered = inPrecedenceOrder(matchers);
  const hasStyle = ordered.some((matcher) => matcher.style !== undefined);
  return {
    linkVariants: hasStyle ? (options) => buildLinkVariants(ordered, options) : undefined,
    patterns: ordered.map((matcher) => matcher.pattern),
    pressFor(matchedText) {
      const owner = firstFitting(ordered, matchedText);
      return owner && ((leave) => press(owner, matchedText, leave));
    },
  };
}

function firstFitting<Matcher extends HostMarkdownMatcher>(
  ordered: readonly Matcher[],
  matchedText: string,
): Matcher | null {
  return ordered.find((matcher) => matcher.pattern.matchesText(matchedText)) ?? null;
}
