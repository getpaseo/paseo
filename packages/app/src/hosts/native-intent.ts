import { isImportableConnectionLink } from "@/components/direct-connection-host";
import { isShareIntakeUrl } from "@/share-intake/model";

/**
 * Keeps connection and share links out of Expo Router on native. These links have no matching
 * route. Their listeners still receive them through Linking.
 */
export function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}): string | null {
  if (!isImportableConnectionLink(path) && !isShareIntakeUrl(path)) return path;
  // A launch needs somewhere to start; a running app stays where it is.
  return initial ? "/" : null;
}
