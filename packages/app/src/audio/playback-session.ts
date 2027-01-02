import type { MicrophoneOwners } from "./microphone-owners";

/**
 * The OS audio session around sounds played through the platform file player. The app has one
 * session, shared with every recorder, so a sound may switch it to playback or give it back only
 * while nobody holds the microphone; otherwise the recording would go silent. When a recording
 * outlasts the sound, the recorder gives the session back.
 */
export interface PlaybackSession {
  /** Before a sound plays. */
  begin(): Promise<void>;
  /** After the last queued sound has ended. */
  end(): Promise<void>;
  /** Resolves once no session switch is under way. A recorder waits for it after its claim. */
  settled(): Promise<void>;
}

export interface PlaybackSessionDeps {
  owners: Pick<MicrophoneOwners, "isHeld">;
  /** Switch the session to playback. */
  usePlaybackMode(): Promise<void>;
  /** Give the session back so other apps' audio resumes. */
  deactivate(): Promise<void>;
}

export function createPlaybackSession(deps: PlaybackSessionDeps): PlaybackSession {
  let begun = false;
  let lastChange: Promise<void> = Promise.resolve();

  // One change at a time. The microphone is checked when the change runs, not when it is queued.
  function change(run: () => Promise<void>): Promise<void> {
    const result = lastChange.then(run);
    lastChange = result.catch(() => undefined);
    return result;
  }

  return {
    begin: () =>
      change(async () => {
        begun = true;
        if (!deps.owners.isHeld()) await deps.usePlaybackMode();
      }),
    end: () =>
      change(async () => {
        if (!begun) return;
        begun = false;
        if (!deps.owners.isHeld()) await deps.deactivate();
      }),
    settled: () => lastChange,
  };
}
