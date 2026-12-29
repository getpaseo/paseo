/**
 * Who records from the microphone. On iOS and Android every recorder drives the one native
 * audio engine, so a second recorder starting or stopping capture would cut off the first.
 * The app's own capture (voice mode, composer dictation) always gets the microphone and first
 * stops any plugin recording; a plugin records only while nothing else does. The same rule
 * applies on web so plugins see one behavior on every platform.
 */
export interface MicrophoneClaim {
  /** Give the microphone back. Safe to call more than once. */
  release(): void;
}

export interface MicrophoneOwners {
  /** Claim for app capture. Resolves once any plugin recording has stopped. */
  claimForApp(): Promise<MicrophoneClaim>;
  /**
   * Claim for a plugin recording, or `null` while the app or another plugin records.
   * `stop` runs when app capture takes the microphone; the claim is released after it settles.
   */
  claimForPlugin(stop: () => Promise<void>): MicrophoneClaim | null;
  /** Whether the app or a plugin records, or is about to. */
  isHeld(): boolean;
}

export function createMicrophoneOwners(): MicrophoneOwners {
  let appClaims = 0;
  let plugin: { stop: () => Promise<void>; stopping: Promise<void> | null } | null = null;

  async function stopPlugin(): Promise<void> {
    if (!plugin) return;
    const current = plugin;
    current.stopping ??= current.stop().catch(() => undefined);
    await current.stopping;
    if (plugin === current) plugin = null;
  }

  return {
    async claimForApp() {
      // Count the claim before waiting so a plugin cannot start while the plugin stops.
      appClaims += 1;
      let released = false;
      const claim: MicrophoneClaim = {
        release() {
          if (released) return;
          released = true;
          appClaims -= 1;
        },
      };
      await stopPlugin();
      return claim;
    },

    claimForPlugin(stop) {
      if (appClaims > 0 || plugin) return null;
      const current = { stop, stopping: null };
      plugin = current;
      return {
        release() {
          if (plugin === current) plugin = null;
        },
      };
    },

    isHeld: () => appClaims > 0 || plugin !== null,
  };
}

export const microphoneOwners = createMicrophoneOwners();
