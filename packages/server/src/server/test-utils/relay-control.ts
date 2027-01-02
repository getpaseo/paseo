import type { RelayControl, RelaySettingsInUse } from "../relay-control.js";

/** A relay whose settings never change, for sessions that only read them. */
export function createFixedRelayControl(settings: RelaySettingsInUse): RelayControl {
  return {
    settings: () => settings,
    status: () => settings,
    set: async () => {
      throw new Error("This relay cannot be changed");
    },
  };
}
