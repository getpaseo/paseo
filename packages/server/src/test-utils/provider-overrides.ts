import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";

/** Provider overrides that disable every built-in except the ones named. */
export function onlyEnabledProviders(providers: readonly string[]) {
  return Object.fromEntries(
    BUILTIN_PROVIDER_IDS.map((id) => [id, { enabled: providers.includes(id) }]),
  );
}
