import { rm } from "node:fs/promises";
import { createIsolatedTestDaemonEnv } from "../../../server/src/test-utils/isolated-daemon-env.mjs";

/** What every test daemon runs with: no relay, and speech off unless the shell turns it on. */
export const TEST_DAEMON_ENV_DEFAULTS: Record<string, string> = {
  PASEO_RELAY_ENABLED: "false",
  PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: process.env.PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD ?? "0",
  PASEO_DICTATION_ENABLED: process.env.PASEO_DICTATION_ENABLED ?? "0",
  PASEO_VOICE_MODE_ENABLED: process.env.PASEO_VOICE_MODE_ENABLED ?? "0",
};

/** `base` without inherited daemon settings, so a child only gets what a test passes. */
export function envWithoutPaseo(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !key.startsWith("PASEO_")));
}

/** Environment for a daemon process that owns `paseoHome`. */
export function isolatedDaemonEnv(input: { paseoHome: string; listen: string }): NodeJS.ProcessEnv {
  return {
    ...createIsolatedTestDaemonEnv(envWithoutPaseo(), input.paseoHome),
    ...TEST_DAEMON_ENV_DEFAULTS,
    PASEO_HOME: input.paseoHome,
    PASEO_LISTEN: input.listen,
    CI: "true",
  };
}

/**
 * Removes a daemon's home. A provider CLI probed by that daemon can still be unpacking into it
 * after the daemon exits, so a directory that refills is retried.
 */
export async function removeDaemonHome(paseoHome: string): Promise<void> {
  await rm(paseoHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
