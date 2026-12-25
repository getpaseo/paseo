import { createContext } from "react";
import type { HostMarkdownMatcher } from "@/markdown-matchers";
import type { MarkdownMatchers } from "./renderer";

export interface HostMarkdownMatcherSet {
  serverId: string;
  matchers: MarkdownMatchers;
  /** The registrations behind `matchers`, which say how matches look. */
  registered: readonly HostMarkdownMatcher[];
}

/** One host's Markdown matchers, for the Markdown below that belongs to that host. */
export const HostMarkdownMatchersContext = createContext<HostMarkdownMatcherSet | null>(null);
