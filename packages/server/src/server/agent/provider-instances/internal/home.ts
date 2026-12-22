import type { ProviderInstanceContext } from "@getpaseo/plugin/server/provider";

import { ProviderInstanceConfigurationError } from "./hook-adapter.js";

/** The CLI home an instance with its own directory launches on. */
export interface InstanceHome {
  path: string;
  /** Paseo's own directory, which it may set up. False for one the user named in `env`. */
  managed: boolean;
}

/**
 * The home of an instance whose CLI finds it through the environment variable `variable`, or
 * undefined when the instance has no directory of its own. The instance's own `env` wins at launch,
 * so a home named there is the one in use. An empty value is refused: CLIs read it as unset, which
 * is the user's main account.
 */
export function resolveInstanceHome(
  context: Pick<ProviderInstanceContext, "id" | "instanceDir" | "env">,
  variable: string,
): InstanceHome | undefined {
  const { id, instanceDir, env } = context;
  if (!instanceDir) return undefined;
  const chosen = env[variable];
  if (chosen === "") {
    throw new ProviderInstanceConfigurationError(
      `Provider "${id}" sets an empty ${variable} in env, which would use your main account. Remove it.`,
    );
  }
  return chosen === undefined
    ? { path: instanceDir, managed: true }
    : { path: chosen, managed: false };
}
