/** Unset, empty, and whitespace-only overrides all mean "send no prompt". */
export function readTranscriptionPromptOverride(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.PASEO_DICTATION_TRANSCRIPTION_PROMPT?.trim();
  return value ? value : undefined;
}
