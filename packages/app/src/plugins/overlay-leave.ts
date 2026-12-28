import { createContext, useContext } from "react";

const LeaveOverlayContext = createContext<() => void>(() => {});

/**
 * Closes the popover, sheet or modal a plugin's UI is in. Provide it inside the overlay's body:
 * native sheets teleport their children, so a provider around the trigger does not reach them.
 */
export const PluginOverlayLeaveProvider = LeaveOverlayContext.Provider;

/** For host components that send the user elsewhere: leave first, or the overlay covers it. */
export function useLeavePluginOverlay(): () => void {
  return useContext(LeaveOverlayContext);
}
