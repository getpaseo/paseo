interface PlaybackEvent {
  type?: string;
  turn?: { role?: string };
}

/** Leave capture running when the user cuts off the current spoken reply. */
export function createVoicePlaybackGate(setOutputEnabled: (enabled: boolean) => void) {
  let suppressed = false;
  const interrupt = () => {
    if (suppressed) return;
    suppressed = true;
    setOutputEnabled(false);
  };
  return {
    interrupt,
    isOutputEnabled: () => !suppressed,
    receive(event: PlaybackEvent) {
      if (
        event.type === "input_audio_buffer.speech_started" ||
        (event.type === "turn.created" && event.turn?.role === "user")
      ) {
        interrupt();
      }
      if (event.type === "turn.created" && event.turn?.role === "assistant") {
        if (suppressed) {
          suppressed = false;
          setOutputEnabled(true);
        }
      }
    },
  };
}
