import { bindNetworkChangeSources, type NetworkChangeListener, type Unsubscribe } from "./model";

// iOS and Android: no OS network signal is bound here. Foregrounding is handled by AppState, and a
// sleep shows up as a late liveness heartbeat in the client.
export function bindNetworkChangeEvents(onChange: NetworkChangeListener): Unsubscribe {
  return bindNetworkChangeSources([], onChange);
}
