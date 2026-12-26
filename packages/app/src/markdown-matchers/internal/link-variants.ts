import type { PluginMarkdownMatcherStyle } from "@getpaseo/plugin/client";
import type {
  MarkdownLinkVariantOptions,
  MarkdownLinkVariants,
} from "@/components/markdown/renderer";
import { markdownLinkLook } from "@/components/markdown/styles";
import { toPluginTheme } from "@/plugins/theme";
import type { HostMarkdownMatcher } from "./matcher";

/** The variants that draw each match in its owner's style. Takes matchers in precedence order. */
export function buildLinkVariants(
  ordered: readonly HostMarkdownMatcher[],
  { theme, proseColor, builtInLinkPattern }: MarkdownLinkVariantOptions,
): MarkdownLinkVariants {
  const linkLook = markdownLinkLook(theme);
  const variants: MarkdownLinkVariants = { [builtInLinkPattern]: linkLook };
  // A matcher without a style still gets an entry, so a later styled one cannot restyle its matches.
  for (const { pattern, style } of ordered) {
    variants[pattern.wholeTextSource] ??= style
      ? resetLook(style, toPluginTheme(theme).colors, proseColor)
      : linkLook;
  }
  return variants;
}

/** Starts from prose, not from the link look. The engine fills an omitted color from the link's. */
function resetLook(
  style: Readonly<PluginMarkdownMatcherStyle>,
  colors: ReturnType<typeof toPluginTheme>["colors"],
  proseColor: string,
) {
  return {
    color: style.color ? colors[style.color] : proseColor,
    underline: style.underline ?? false,
    ...(style.backgroundColor && { backgroundColor: colors[style.backgroundColor] }),
  };
}
