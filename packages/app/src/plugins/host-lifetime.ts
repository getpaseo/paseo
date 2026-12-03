/**
 * How long a host's plugin installations outlive the last mounted `PluginCatalogSync` for it. The app's root tree
 * can unmount and mount again in one navigation (on web, a popstate the router did not push resets the root), and
 * tearing the host down there stopped every plugin client and evaluated its bundle again, so plugin surfaces drew
 * empty until their data came back. A mount within this window keeps the installations; a host that is really gone
 * (removed, or its session ended) is removed once it passes.
 */
export const PLUGIN_HOST_RELEASE_GRACE_MS = 1_000;

interface HostLifetimeDeps {
  remove: (serverId: string) => void;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  graceMs?: number;
}

export function createPluginHostLifetimes({
  remove,
  setTimer = (run, ms) => setTimeout(run, ms),
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  graceMs = PLUGIN_HOST_RELEASE_GRACE_MS,
}: HostLifetimeDeps) {
  const holders = new Map<string, number>();
  const pending = new Map<string, unknown>();
  return {
    /** Holds `serverId`'s installations until the returned release; a release removes them after the grace. */
    retain(serverId: string): () => void {
      const timer = pending.get(serverId);
      if (timer !== undefined) {
        clearTimer(timer);
        pending.delete(serverId);
      }
      holders.set(serverId, (holders.get(serverId) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (holders.get(serverId) ?? 1) - 1;
        if (left > 0) {
          holders.set(serverId, left);
          return;
        }
        holders.delete(serverId);
        pending.set(
          serverId,
          setTimer(() => {
            pending.delete(serverId);
            if (!holders.has(serverId)) remove(serverId);
          }, graceMs),
        );
      };
    },
  };
}
