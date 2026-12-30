import { createAudioEngine, type AudioEngine, type AudioPlaybackSource } from "@/audio";
import type { AudioFocusCoordinator } from "@/audio/audio-focus";
import { audioFocus } from "@/audio/audio-focus";
import type {
  PluginAudioHost,
  PluginAudioOpenOptions,
  PluginAudioSession,
} from "@getpaseo/plugin/client";

export interface PluginAudioHostDeps {
  createEngine?: typeof createAudioEngine;
  focus?: AudioFocusCoordinator;
  lifetimeSignal?: AbortSignal;
}

let nextSessionId = 1;

export function createPluginAudioHost(deps: PluginAudioHostDeps = {}): PluginAudioHost {
  const createEngine = deps.createEngine ?? createAudioEngine;
  const focus = deps.focus ?? audioFocus;
  const lifetimeSignal = deps.lifetimeSignal;
  const sessions = new Set<PluginAudioSession>();

  if (lifetimeSignal) {
    if (lifetimeSignal.aborted) {
      // No sessions can exist yet; open() rejects via the same check.
    } else {
      lifetimeSignal.addEventListener(
        "abort",
        () => {
          for (const session of sessions) {
            void session.close().catch(() => undefined);
          }
        },
        { once: true },
      );
    }
  }

  return {
    async open(options: PluginAudioOpenOptions = {}): Promise<PluginAudioSession> {
      if (lifetimeSignal?.aborted) {
        throw new Error("Plugin audio host is closed");
      }
      const captureMode = options.captureMode ?? "conversation";
      if (captureMode !== "conversation" && captureMode !== "dictation") {
        throw new Error(`Unsupported plugin audio captureMode: ${String(captureMode)}`);
      }
      const sessionId = `plugin-audio-${nextSessionId++}`;
      const captureListeners = new Set<(pcm: Uint8Array) => void>();
      const volumeListeners = new Set<(level: number) => void>();
      const interruptionListeners = new Set<(reason: string) => void>();
      let capturing = false;
      let starting: Promise<void> | null = null;
      let releaseFocus: (() => void) | null = null;
      let closed = false;
      let closePromise: Promise<void> | null = null;

      const emitInterruption = (reason: string) => {
        for (const listener of interruptionListeners) {
          try {
            listener(reason);
          } catch {
            // Listener errors must not break teardown.
          }
        }
      };

      const engine: AudioEngine = createEngine(
        {
          onCaptureData: (pcm) => {
            for (const listener of captureListeners) listener(pcm);
          },
          onVolumeLevel: (level) => {
            for (const listener of volumeListeners) listener(level);
          },
          onInterruption: () => emitInterruption("interruption"),
        },
        { captureMode },
      );

      function releaseFocusClaim(): void {
        const release = releaseFocus;
        releaseFocus = null;
        release?.();
      }

      async function suspendFromFocus(): Promise<void> {
        if (!capturing) return;
        capturing = false;
        emitInterruption("audio-focus");
        try {
          await engine.stopCapture({ discard: true });
        } finally {
          releaseFocusClaim();
        }
      }

      const session: PluginAudioSession = {
        sampleRate: 16000,
        async startCapture() {
          if (closed) throw new Error("Plugin audio session is closed");
          if (capturing) return;
          if (starting) return starting;
          starting = (async () => {
            const release = await focus.claimPluginCapture(sessionId, suspendFromFocus);
            releaseFocus = release;
            try {
              await engine.initialize();
              await engine.startCapture();
              capturing = true;
            } catch (error) {
              releaseFocusClaim();
              throw error;
            }
          })();
          try {
            await starting;
          } finally {
            starting = null;
          }
        },
        async stopCapture(stopOptions?: { discard?: boolean }) {
          if (closed) return;
          if (!capturing && !releaseFocus) return;
          capturing = false;
          try {
            await engine.stopCapture(stopOptions);
          } finally {
            releaseFocusClaim();
          }
        },
        onCaptureData(listener) {
          captureListeners.add(listener);
          return () => {
            captureListeners.delete(listener);
          };
        },
        onVolume(listener) {
          volumeListeners.add(listener);
          return () => {
            volumeListeners.delete(listener);
          };
        },
        onInterruption(listener) {
          interruptionListeners.add(listener);
          return () => {
            interruptionListeners.delete(listener);
          };
        },
        async playPcm(data: Uint8Array, playOptions: { sampleRate: number }) {
          if (closed) throw new Error("Plugin audio session is closed");
          if (!(data instanceof Uint8Array) || data.byteLength === 0) {
            throw new Error("playPcm requires a non-empty Uint8Array");
          }
          const sampleRate = playOptions?.sampleRate;
          if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
            throw new Error("playPcm requires a positive sampleRate");
          }
          const bytes = Uint8Array.from(data);
          const source: AudioPlaybackSource = {
            size: bytes.byteLength,
            type: `audio/pcm;rate=${sampleRate};bits=16`,
            async arrayBuffer() {
              return Uint8Array.from(bytes).buffer;
            },
          };
          await engine.play(source);
        },
        clearPlayback() {
          if (closed) return;
          engine.stop();
          engine.clearQueue();
        },
        close() {
          if (closePromise) return closePromise;
          closed = true;
          closePromise = (async () => {
            if (capturing || releaseFocus) {
              capturing = false;
              try {
                await engine.stopCapture({ discard: true });
              } catch {
                // Close must destroy the engine even if capture stop fails.
              } finally {
                releaseFocusClaim();
              }
            }
            captureListeners.clear();
            volumeListeners.clear();
            interruptionListeners.clear();
            try {
              await engine.destroy();
            } finally {
              sessions.delete(session);
            }
          })();
          return closePromise;
        },
      };
      sessions.add(session);
      return session;
    },
  };
}
