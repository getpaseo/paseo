export {
  type RouteLeaveGuard,
  confirmRouteLeaveIfDirty,
  registerActiveRouteLeaveGuard as registerRouteLeaveGuard,
} from "./active-guard";

/**
 * Installs the web browser history (`popstate`) guard before Expo Router mounts
 * its own `popstate` listener. No-op on native, where React Navigation's
 * `beforeRemove` owns swipe-back and hardware Back interception.
 */
export function installRouteLeavePopStateGuard(): void {
  // Native platforms handle back navigation through React Navigation's beforeRemove event.
}
