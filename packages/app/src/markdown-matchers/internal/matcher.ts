import type { PluginMarkdownMatcherStyle } from "@getpaseo/plugin/client";
import type { MarkdownMatcherPattern } from "../pattern";

/** One Markdown matcher a plugin registered on a host. */
export interface HostMarkdownMatcher {
  readonly pluginId: string;
  readonly id: string;
  readonly pattern: MarkdownMatcherPattern;
  /** Omit to draw matches as links. */
  readonly style?: Readonly<PluginMarkdownMatcherStyle>;
}
