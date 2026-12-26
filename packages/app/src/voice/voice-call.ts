// Only Android needs help to keep a voice session alive in the background (voice-call.native.ts).
export function startVoiceCall(): void {}

export function stopVoiceCall(): void {}

export function confirmVoiceCall(): void {}

export function setVoiceCallMuted(_muted: boolean): void {}

export function onVoiceCallAction(_handler: (action: "hangUp" | "toggleMute") => void): () => void {
  return () => {};
}
