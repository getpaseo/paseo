import { useCallback, useMemo, useState } from "react";
import type { PluginComposerModelAvailability } from "@getpaseo/plugin/client";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";

interface ModelFilter {
  serverId: string;
  draftId: string;
  provider: string;
  modelIds: ReadonlySet<string>;
}

export function useDraftModelAvailability({
  serverId,
  draftId,
  providers,
}: {
  serverId: string;
  draftId: string;
  providers: ProviderSelectorProvider[];
}) {
  const [registrations, setRegistrations] = useState<readonly ModelFilter[]>([]);
  const filters = useMemo(
    () =>
      registrations.filter((filter) => filter.serverId === serverId && filter.draftId === draftId),
    [draftId, registrations, serverId],
  );

  const register = useCallback(
    ({ provider, modelIds }: PluginComposerModelAvailability) => {
      const filter: ModelFilter = { serverId, draftId, provider, modelIds: new Set(modelIds) };
      setRegistrations((current) => [...current, filter]);
      return () => {
        setRegistrations((current) => current.filter((entry) => entry !== filter));
      };
    },
    [draftId, serverId],
  );

  const allows = useCallback(
    (provider: string, modelId: string) =>
      filters.every((filter) => filter.provider !== provider || filter.modelIds.has(modelId)),
    [filters],
  );

  const availableProviders = useMemo(
    () =>
      filters.length === 0
        ? providers
        : providers.map((provider) => {
            const selection = provider.modelSelection;
            if (
              selection.kind !== "models" ||
              !filters.some((filter) => filter.provider === provider.id)
            ) {
              return provider;
            }
            const rows = selection.rows.filter((row) => allows(provider.id, row.modelId));
            return { ...provider, modelSelection: { ...selection, rows } };
          }),
    [allows, filters, providers],
  );

  return { register, allows, providers: availableProviders };
}
