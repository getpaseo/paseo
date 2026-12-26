import type { AudioEngine } from "./audio-engine-types";

type PlaybackOwner = Pick<AudioEngine, "stop" | "clearQueue">;

/**
 * The playback engine shared by voice mode and plugin `playAudio` output.
 * Dictation captures through its own engine, so it cancels this shared playback before it
 * starts capturing: the microphone must not record a reply that is still being spoken.
 */
let owner: PlaybackOwner | null = null;

/** Makes `engine` the playback the app-wide controls stop. Returns a cleanup for its owner. */
export function setSharedPlaybackEngine(engine: PlaybackOwner): () => void {
  owner = engine;
  return () => {
    if (owner === engine) {
      owner = null;
    }
  };
}

/** Stops the clip that is playing and drops the queued clips. */
export function stopSharedPlayback(): void {
  owner?.stop();
  owner?.clearQueue();
}
