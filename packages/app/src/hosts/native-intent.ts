import { isImportableConnectionLink } from "@/components/direct-connection-host";

/**
 * Keeps Expo Router away from connection links on native. Their path names no route, so
 * routing one replaces the whole app, and whatever was pairing it, with the unmatched-route
 * screen. `onLinkOpened` still receives the link as it was opened.
 */
export function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}): string | null {
  if (!isImportableConnectionLink(path)) return path;
  // A launch needs somewhere to start; a running app stays where it is.
  return initial ? "/" : null;
}
