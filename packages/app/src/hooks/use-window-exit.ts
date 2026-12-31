export interface WindowExitParams {
  enabled: boolean;
  onExit: () => void;
}

/** Outside the browser a pointer that leaves the window also leaves the view it was on. */
export function useWindowExit(_params: WindowExitParams): void {}
