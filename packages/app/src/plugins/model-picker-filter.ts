import type { AgentProfilePicker } from "@/agent-profiles";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import type { InstalledPlugin } from "./types";

export function filterComposerModelPicker(
  plugins: readonly Pick<InstalledPlugin, "serverId" | "modelPickerFilters">[],
  serverId: string | null,
  providers: ProviderSelectorProvider[],
  profiles: AgentProfilePicker | null,
  selectedProvider: string,
) {
  const filters = plugins.flatMap((p) =>
    p.serverId === serverId ? (p.modelPickerFilters ?? []) : [],
  );
  if (!filters.length) return { providers, profiles };
  const hiddenProfiles = new Set(filters.flatMap((f) => f.hiddenProfileIds));
  const hiddenProviders = new Set(filters.flatMap((f) => f.hiddenProviderIds));
  const selectedLabel = filters.find(
    (f) => f.selectedProviderLabel && f.hiddenProviderIds.includes(selectedProvider),
  )?.selectedProviderLabel;
  return {
    profiles: profiles && {
      ...profiles,
      rows: profiles.rows.filter((r) => !hiddenProfiles.has(r.id)),
    },
    providers: providers.flatMap((provider) => {
      if (!hiddenProviders.has(provider.id)) return [provider];
      if (provider.id !== selectedProvider) return [];
      if (!selectedLabel) return [provider];
      const selection = provider.modelSelection;
      return [
        {
          ...provider,
          label: selectedLabel,
          modelSelection:
            selection.kind === "models"
              ? {
                  ...selection,
                  rows: selection.rows.map((row) => ({ ...row, providerLabel: selectedLabel })),
                }
              : selection,
        },
      ];
    }),
  };
}
