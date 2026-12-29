import { useState } from "react";

/**
 * True from the first time `needed` is, and from then on. For the menus, dialogs, and hover
 * controls that every row of a long list carries and few rows ever show: a row pays for one when
 * it is first used, and closing or fading it afterwards works as if it had always been there.
 */
export function useMountedOnceNeeded(needed: boolean): boolean {
  const [mounted, setMounted] = useState(needed);
  if (needed && !mounted) setMounted(true);
  return mounted || needed;
}
