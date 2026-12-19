import { useEffect, useRef, useState } from "react";

/** How long a dialog takes to fade in or out. The fade views and the presence share it. */
export const DIALOG_FADE_MS = 160;

/**
 * Whether the dialog is still on screen: it stays mounted while it fades out, so a host that
 * unmounts at once still shows the fade.
 *
 * The result stays true from the moment `visible` turns false until the fade ends, then drops and
 * `onFadedOut` runs once. Opening again mid-fade cancels the pending removal.
 *
 * Pass `enabled: false` for a presentation that animates itself, such as the compact sheet: the
 * hook then mirrors `visible` and never reports. A dialog that turns `enabled: false` mid-fade
 * finishes at once, and one that turns it while still open is never reported gone.
 */
export function useIsDialogPresent({
  visible,
  enabled = true,
  onFadedOut,
}: {
  visible: boolean;
  enabled?: boolean;
  onFadedOut?: () => void;
}): boolean {
  const [mounted, setMounted] = useState(enabled && visible);
  // While the dialog is open, `mounted` follows `enabled`. A dialog that stops being one while open
  // (the window narrows into a compact sheet) has no fade owed when it closes.
  if (visible && mounted !== enabled) {
    setMounted(enabled);
  }

  const onFadedOutRef = useRef(onFadedOut);
  onFadedOutRef.current = onFadedOut;

  useEffect(() => {
    if (visible || !mounted) return;
    const finish = () => {
      setMounted(false);
      onFadedOutRef.current?.();
    };
    if (!enabled) {
      finish();
      return;
    }
    const timeout = setTimeout(finish, DIALOG_FADE_MS);
    return () => clearTimeout(timeout);
  }, [visible, mounted, enabled]);

  return visible || mounted;
}
