import { useCallback, useState } from "react";
import type { MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { ACP_PROVIDER_CATALOG, type AcpProviderCatalogEntry } from "@/data/acp-provider-catalog";
import type { HostFeatureName } from "@/runtime/host-features";

export type AcpProviderCatalogItem = AcpProviderCatalogEntry;

export function getAcpProviderCatalog(): AcpProviderCatalogItem[] {
  return ACP_PROVIDER_CATALOG;
}

/** The catalog's install guide for a provider added from it, or null for any other provider. */
export function readAcpProviderInstallGuide(provider: string): string | null {
  return ACP_PROVIDER_CATALOG.find((entry) => entry.id === provider)?.installLink ?? null;
}

// COMPAT(gooseProvider): added in v0.17.0, remove after 2027-05-20 once host floor includes the bundled adapter.
// COMPAT(hermesProvider): added in v0.17.4, remove after 2027-05-23 once host floor includes the bundled adapter.
// COMPAT(cursorProvider): added in v0.24.0, remove after 2028-01-01 once host floor includes the bundled adapter.
const LEGACY_ACP_FALLBACK_FEATURES: ReadonlySet<HostFeatureName> = new Set([
  "gooseProvider",
  "hermesProvider",
  "cursorProvider",
]);

export function buildAcpProviderConfigPatch(
  entry: AcpProviderCatalogItem,
  hostSupports: (feature: HostFeatureName) => boolean = () => false,
): MutableDaemonConfigPatch {
  if (entry.bundledProvider) {
    const feature = entry.bundledProvider.hostFeature;
    if (hostSupports(feature)) {
      return { providers: { [entry.id]: { enabled: true } } };
    }
    // COMPAT(hopliteProvider): added after v0.11.2, remove after 2027-04-15 once host floor includes the bundled adapter.
    // COMPAT(fxProvider): added after v0.15.3, remove after 2027-05-09 once host floor includes the bundled adapter.
    if (!LEGACY_ACP_FALLBACK_FEATURES.has(feature)) {
      throw new Error(`Update the host to add ${entry.title}.`);
    }
  }
  return {
    providers: {
      [entry.id]: {
        extends: "acp",
        label: entry.title,
        description: entry.description,
        command: [...entry.command],
        env: entry.env ? { ...entry.env } : {},
        ...(entry.params ? { params: { ...entry.params } } : {}),
      },
    },
  };
}

export function useAcpProviderCatalog() {
  const [entries] = useState<AcpProviderCatalogItem[]>(ACP_PROVIDER_CATALOG);

  const refetch = useCallback(async () => entries, [entries]);

  return { entries, loading: false, error: null, refetch };
}
