import { isHttpUrl } from "@/utils/http-url";
import { openExternalUrl } from "@/utils/open-external-url";

/**
 * Forge-supplied URLs (PR links, CI check runs, pipeline jobs, review threads) are
 * strictly web URLs. Modern daemons validate them with `checkUrlSchema`, and this
 * guard enforces the same HTTP(S) contract when connected to older daemons.
 */
export async function openForgeUrl(
  url: string | null | undefined,
  open: (url: string) => Promise<void> = openExternalUrl,
): Promise<void> {
  if (!url || !isHttpUrl(url)) {
    return;
  }
  await open(url);
}
