// Network and wake events that should make every host check its connection right away.
// A socket that died across a network switch or a sleep still reads OPEN, so waiting for the
// heartbeat to notice costs the user several seconds of "Reconnecting".

export type NetworkChangeListener = () => void;
export type Unsubscribe = () => void;

/** One platform signal (browser online, connection type change, desktop resume, OS network). */
export type NetworkChangeSource = (onChange: NetworkChangeListener) => Unsubscribe;

export function bindNetworkChangeSources(
  sources: readonly NetworkChangeSource[],
  onChange: NetworkChangeListener,
): Unsubscribe {
  const unsubscribes = sources.map((source) => source(onChange));
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

export interface NetworkSnapshot {
  isConnected: boolean | null;
  type: string | null;
}

/**
 * Turns a stream of OS network states into change events: the device came back online, or it
 * moved to another network (Wi-Fi to cellular, a new Wi-Fi) while online. Going offline is not a
 * change worth acting on; the first state only records the baseline.
 */
export function createNetworkTransitionFilter(onChange: NetworkChangeListener) {
  let previous: NetworkSnapshot | null = null;
  return (next: NetworkSnapshot): void => {
    const before = previous;
    previous = next;
    if (!before || next.isConnected !== true) return;
    if (before.isConnected !== true || before.type !== next.type) onChange();
  };
}

export interface BrowserNetworkTarget {
  addEventListener(type: "online", listener: () => void): void;
  removeEventListener(type: "online", listener: () => void): void;
}

export interface BrowserConnectionTarget {
  type?: string;
  effectiveType?: string;
  addEventListener(type: "change", listener: () => void): void;
  removeEventListener(type: "change", listener: () => void): void;
}

/** `window` fires "online" when the browser regains a network. */
export function browserOnlineSource(target: BrowserNetworkTarget | undefined): NetworkChangeSource {
  return (onChange) => {
    if (!target) return () => {};
    const listener = () => onChange();
    target.addEventListener("online", listener);
    return () => target.removeEventListener("online", listener);
  };
}

/**
 * `navigator.connection` (Chromium, Electron, Android WebView) fires "change" on interface
 * switches and on effective-bandwidth estimates; only a changed `type` (where exposed) or a
 * changed estimate is passed on, so steady-state noise does not reach the hosts.
 */
export function browserConnectionSource(
  connection: BrowserConnectionTarget | undefined,
): NetworkChangeSource {
  return (onChange) => {
    if (!connection) return () => {};
    let last = `${connection.type ?? ""}/${connection.effectiveType ?? ""}`;
    const listener = () => {
      const next = `${connection.type ?? ""}/${connection.effectiveType ?? ""}`;
      if (next === last) return;
      last = next;
      onChange();
    };
    connection.addEventListener("change", listener);
    return () => connection.removeEventListener("change", listener);
  };
}
