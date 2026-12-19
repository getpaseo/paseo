import { getIsElectronRuntime } from "@/constants/layout";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import {
  bindNetworkChangeSources,
  browserConnectionSource,
  browserOnlineSource,
  type BrowserConnectionTarget,
  type NetworkChangeListener,
  type NetworkChangeSource,
  type Unsubscribe,
} from "./model";

// Electron's main process forwards powerMonitor "resume": a laptop that slept keeps its window
// visible, so no visibility change tells the renderer the socket may be gone.
const desktopResumeSource: NetworkChangeSource = (onChange) => {
  if (!getIsElectronRuntime()) return () => {};
  let unlisten: (() => void) | null = null;
  let cancelled = false;
  void listenToDesktopEvent("system-resumed", () => onChange())
    .then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
      return undefined;
    })
    .catch(() => undefined);
  return () => {
    cancelled = true;
    unlisten?.();
  };
};

export function bindNetworkChangeEvents(onChange: NetworkChangeListener): Unsubscribe {
  const browserWindow = typeof window === "undefined" ? undefined : window;
  const connection =
    typeof navigator === "undefined"
      ? undefined
      : (navigator as Navigator & { connection?: BrowserConnectionTarget }).connection;
  return bindNetworkChangeSources(
    [browserOnlineSource(browserWindow), browserConnectionSource(connection), desktopResumeSource],
    onChange,
  );
}
