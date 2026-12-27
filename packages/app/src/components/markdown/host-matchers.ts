import { createContext } from "react";
import type { MarkdownMatchers } from "./renderer";

export interface HostMarkdownMatcherSet {
  serverId: string;
  matchers: MarkdownMatchers;
}

/** One host's Markdown matchers, for the Markdown below that belongs to that host. */
export const HostMarkdownMatchersContext = createContext<HostMarkdownMatcherSet | null>(null);
