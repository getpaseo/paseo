export interface AudioFocusCoordinator {
  /** Register the built-in voice suspend callback; returns an unregister function. */
  registerVoiceSuspend(suspend: () => Promise<void>): () => void;
  /** Claim capture focus for a plugin session, suspending built-in voice first. */
  claimPluginCapture(sessionId: string, suspend: () => Promise<void>): Promise<() => void>;
  /** Claim focus for built-in voice, suspending any active plugin capture first. */
  claimVoice(): Promise<() => void>;
  hasPluginCapture(): boolean;
  hasVoiceFocus(): boolean;
}

export function createAudioFocusCoordinator(): AudioFocusCoordinator {
  let voiceSuspend: (() => Promise<void>) | null = null;
  let voiceHeld = false;
  let plugin: { id: string; suspend: () => Promise<void> } | null = null;

  function releasePluginIf(id: string): void {
    if (plugin?.id === id) plugin = null;
  }

  return {
    registerVoiceSuspend(suspend) {
      voiceSuspend = suspend;
      return () => {
        if (voiceSuspend === suspend) voiceSuspend = null;
      };
    },
    async claimPluginCapture(sessionId, suspend) {
      if (voiceHeld && voiceSuspend) {
        await voiceSuspend();
      }
      if (plugin && plugin.id !== sessionId) {
        const previous = plugin;
        plugin = null;
        await previous.suspend();
      }
      plugin = { id: sessionId, suspend };
      let released = false;
      return () => {
        if (released) return;
        released = true;
        releasePluginIf(sessionId);
      };
    },
    async claimVoice() {
      if (plugin) {
        const current = plugin;
        plugin = null;
        await current.suspend();
      }
      voiceHeld = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        voiceHeld = false;
      };
    },
    hasPluginCapture: () => plugin !== null,
    hasVoiceFocus: () => voiceHeld,
  };
}

/** Process-wide focus coordinator shared by built-in voice and plugin audio sessions. */
export const audioFocus = createAudioFocusCoordinator();
