import { addNetworkStateListener } from "expo-network";
import {
  bindNetworkChangeSources,
  createNetworkTransitionFilter,
  type NetworkChangeListener,
  type NetworkChangeSource,
  type Unsubscribe,
} from "./model";

// iOS and Android: the OS reports connectivity and the active interface. Foregrounding is
// handled by AppState separately.
const osNetworkSource: NetworkChangeSource = (onChange) => {
  const onState = createNetworkTransitionFilter(onChange);
  const subscription = addNetworkStateListener((state) =>
    onState({ isConnected: state.isConnected ?? null, type: state.type ?? null }),
  );
  return () => subscription.remove();
};

export function bindNetworkChangeEvents(onChange: NetworkChangeListener): Unsubscribe {
  return bindNetworkChangeSources([osNetworkSource], onChange);
}
