/** `base` without inherited daemon settings, so a child only gets what a test passes. */
export function envWithoutPaseo(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !key.startsWith("PASEO_")));
}

/** Environment for a daemon process that owns `paseoHome`, with relay and speech off. */
export function isolatedDaemonEnv(input: { paseoHome: string; listen: string }): NodeJS.ProcessEnv {
  return {
    ...envWithoutPaseo(),
    HOME: input.paseoHome,
    USERPROFILE: input.paseoHome,
    PASEO_HOME: input.paseoHome,
    PASEO_LISTEN: input.listen,
    PASEO_RELAY_ENABLED: "false",
    PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
    PASEO_DICTATION_ENABLED: "0",
    PASEO_VOICE_MODE_ENABLED: "0",
    CI: "true",
  };
}
