import type {
  ProviderInstanceContext,
  ResolvedDirectoryField,
} from "@getpaseo/plugin/server/provider";

import { ProviderInstanceConfigurationError } from "./hook-adapter.js";

/**
 * The home of an instance whose CLI finds it through the environment variable `variable`, or
 * undefined when the instance has no directory of its own. The instance's own `env` wins at launch,
 * so a home named there is the one in use. An empty value is refused: CLIs read it as unset, which
 * is the user's main account.
 */
export function resolveInstanceHome(
  context: Pick<ProviderInstanceContext, "id" | "env">,
  variable: string,
  directory: ResolvedDirectoryField | undefined,
): ResolvedDirectoryField | undefined {
  const { id, env } = context;
  if (!directory) return undefined;
  const chosen = env[variable];
  if (chosen === "") {
    throw new ProviderInstanceConfigurationError(
      `Provider "${id}" sets an empty ${variable} in env, which would use your main account. Remove it.`,
    );
  }
  return chosen === undefined ? directory : { path: chosen, mode: "custom" };
}
