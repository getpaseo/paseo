import type {
  ProviderInstanceContext,
  ResolvedDirectoryField,
} from "@getpaseo/plugin/server/provider";

import { ProviderInstanceConfigurationError } from "./hook-adapter.js";

/** Session discovery needs the effective path even when launching is blocked for repair. */
export function selectInstanceHome(
  { env }: Pick<ProviderInstanceContext, "env">,
  variable: string,
  directory: ResolvedDirectoryField | undefined,
) {
  const override = env[variable];
  const selected: ResolvedDirectoryField | undefined =
    override === undefined ? directory : { path: override, mode: "custom" };

  return {
    path: selected?.path,
    forLaunch(id: string): ResolvedDirectoryField | undefined {
      // Without a directory selection the CLI inherits the user's environment unchanged.
      if (!directory) return undefined;
      if (override === "") {
        throw new ProviderInstanceConfigurationError(
          `Provider "${id}" sets an empty ${variable} in env, which would use your main account. Remove it.`,
        );
      }
      return selected;
    },
  };
}
