// `codex update` recognizes a standalone install only when the
// executable lives under `$CODEX_HOME/packages/standalone/`. A provider whose env points
// CODEX_HOME elsewhere (an account instance, or a profile with its own CODEX_HOME) makes it
// exit 1 with "Could not detect the Codex installation method". Updating replaces the shared
// binary, not the account, so the updater runs with the CODEX_HOME that owns the executable.
import path from "node:path";
import type { ProviderEnvSpec } from "../provider-launch-config.js";

const STANDALONE_SEGMENT = `${path.sep}packages${path.sep}standalone${path.sep}`;

/** The Codex home that owns a resolved standalone executable, or null for other installs. */
function codexStandaloneHome(executablePath: string): string | null {
  const index = executablePath.lastIndexOf(STANDALONE_SEGMENT);
  return index > 0 ? executablePath.slice(0, index) : null;
}

/** The updater env: CODEX_HOME follows the standalone install; other installs keep `env`. */
export function codexUpdateEnv(env: ProviderEnvSpec, executablePath: string): ProviderEnvSpec {
  const home = codexStandaloneHome(executablePath);
  return home ? { ...env, envOverlay: { ...env.envOverlay, CODEX_HOME: home } } : env;
}
