import { useEffect, useState } from "react";
import { subscribeToRelativeTimeTick } from "@/utils/relative-time-ticker";

/**
 * The current time as a render input, updated while a relative-time label is mounted. A label
 * that starts ticking after mount, such as an error's retry time arriving, reads the time then
 * rather than waiting up to a minute for the next tick.
 */
export function useRelativeTimeTick({ enabled }: { enabled: boolean }): number {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!enabled) return undefined;
    setNow(Date.now());
    return subscribeToRelativeTimeTick("minute", () => setNow(Date.now()));
  }, [enabled]);
  return now;
}
