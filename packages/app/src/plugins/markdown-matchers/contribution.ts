import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginMarkdownMatcherContribution,
  PluginMarkdownMatcherStyle,
} from "@getpaseo/plugin/client";
import {
  compileMarkdownMatcherPattern,
  type MarkdownMatcherPattern,
} from "@/markdown-matchers/pattern";

// Exhaustive so that a new theme color does not compile until it is listed here.
const THEME_COLORS: Record<keyof PluginTheme["colors"], true> = {
  surface0: true,
  surface1: true,
  surface2: true,
  border: true,
  foreground: true,
  foregroundMuted: true,
  accent: true,
  accentForeground: true,
  statusSuccess: true,
  statusWarning: true,
  statusDanger: true,
};
const THEME_COLOR_NAMES: ReadonlySet<string> = new Set(Object.keys(THEME_COLORS));

/** A registered Markdown matcher, with its pattern compiled and its style checked. */
export interface PluginMarkdownMatcher {
  id: string;
  pattern: MarkdownMatcherPattern;
  style?: PluginMarkdownMatcherStyle;
  onPress: PluginMarkdownMatcherContribution["onPress"];
}

/** Throws what the plugin author has to change. `id` is already checked. */
export function parsePluginMarkdownMatcher(
  id: string,
  contribution: PluginMarkdownMatcherContribution,
): PluginMarkdownMatcher {
  const fail = (problem: string) => new Error(`Markdown matcher "${id}": ${problem}`);
  if (typeof contribution.onPress !== "function") {
    throw new Error(`Markdown matcher "${id}" has no onPress`);
  }
  if (!(contribution.pattern instanceof RegExp)) {
    throw fail("pattern must be a RegExp");
  }
  const compiled = compileMarkdownMatcherPattern(contribution.pattern);
  if (!compiled.ok) {
    throw fail(compiled.problem);
  }
  const matcher: PluginMarkdownMatcher = {
    id,
    pattern: compiled.pattern,
    onPress: (context) => contribution.onPress(context),
  };
  const style: unknown = contribution.style;
  if (style === undefined) return matcher;
  if (typeof style !== "object" || style === null || Array.isArray(style)) {
    throw fail("style must be an object");
  }
  const { color, backgroundColor, underline } = style as PluginMarkdownMatcherStyle;
  for (const [field, value] of Object.entries({ color, backgroundColor })) {
    if (value !== undefined && !THEME_COLOR_NAMES.has(value)) {
      throw fail(`style.${field} must be a theme color name`);
    }
  }
  if (underline !== undefined && typeof underline !== "boolean") {
    throw fail("style.underline must be a boolean");
  }
  return { ...matcher, style: { color, backgroundColor, underline } };
}
