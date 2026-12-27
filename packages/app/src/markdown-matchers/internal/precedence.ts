import type { HostMarkdownMatcher } from "./matcher";

/**
 * Earlier matchers win: by plugin id, then by the order a plugin registered in, which the caller's
 * list keeps. Ids compare by code unit so every device agrees.
 */
export function inPrecedenceOrder<Matcher extends HostMarkdownMatcher>(
  matchers: readonly Matcher[],
): Matcher[] {
  // Not `toSorted`: Hermes, which runs the app on iOS and Android, doesn't have it.
  return [...matchers].sort((a, b) => compareCodeUnits(a.pluginId, b.pluginId));
}

function compareCodeUnits(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}
