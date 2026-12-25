import type { PluginTheme } from "@getpaseo/plugin";
import type { MarkdownMatcherPattern } from "../pattern";

/** How a matcher's matches are drawn, in place of the link look. */
export interface MarkdownMatcherStyle {
  readonly color?: keyof PluginTheme["colors"];
  readonly backgroundColor?: keyof PluginTheme["colors"];
  readonly underline?: boolean;
}

/** One Markdown matcher a plugin registered on a host. */
export interface HostMarkdownMatcher {
  readonly pluginId: string;
  readonly id: string;
  readonly pattern: MarkdownMatcherPattern;
  /** Omit to draw matches as links. */
  readonly style?: MarkdownMatcherStyle;
}
