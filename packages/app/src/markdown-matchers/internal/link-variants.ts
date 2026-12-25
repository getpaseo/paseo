import type { MarkdownStyle } from "react-native-enriched-markdown";
import { markdownLinkLook, markdownProseColor } from "@/components/markdown/styles";
import { toPluginTheme } from "@/plugins/theme";
import type { Theme } from "@/styles/theme";
import type { HostMarkdownMatcher, MarkdownMatcherStyle } from "./matcher";
import { inPrecedenceOrder } from "./precedence";

type LinkVariants = NonNullable<MarkdownStyle["linkVariants"]>;

interface LinkVariantOptions {
  theme: Theme;
  /** The surface draws its prose muted. */
  muted?: boolean;
  /** The source of the pattern for Paseo's own links, which keep the link look. */
  ownTextPatternSource?: string;
}

/**
 * The `markdownStyle.linkVariants` that draw a host's matches, or undefined when every match looks
 * like a link and the static style already does it.
 *
 * Use the result in place of the static `linkVariants`, not after them: the static entry matches
 * any text that is not a URL, and the engine takes the first key that matches.
 */
export function buildMarkdownMatcherLinkVariants(
  matchers: readonly HostMarkdownMatcher[],
  { theme, muted = false, ownTextPatternSource }: LinkVariantOptions,
): LinkVariants | undefined {
  if (matchers.every((matcher) => matcher.style === undefined)) {
    return undefined;
  }
  const linkLook = markdownLinkLook(theme);
  const variants: LinkVariants = {};
  if (ownTextPatternSource !== undefined) {
    variants[`^(?:${ownTextPatternSource})$`] = linkLook;
  }
  // A matcher without a style still gets an entry, so a later styled one cannot restyle its matches.
  for (const { pattern, style } of inPrecedenceOrder(matchers)) {
    variants[pattern.wholeTextSource] ??= style ? resetLook(style, theme, muted) : linkLook;
  }
  return variants;
}

/** Starts from prose, not from the link look. The engine fills an omitted color from the link's. */
function resetLook(style: MarkdownMatcherStyle, theme: Theme, muted: boolean) {
  const { colors } = toPluginTheme(theme);
  return {
    color: style.color ? colors[style.color] : markdownProseColor(theme, muted),
    underline: style.underline ?? false,
    ...(style.backgroundColor && { backgroundColor: colors[style.backgroundColor] }),
  };
}
