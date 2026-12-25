import PackagePlus from "lucide-react-native/icons/package-plus";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { SvgXml } from "react-native-svg";
import { withUnistyles } from "react-native-unistyles";
import type { SheetHeaderSearch } from "@/components/adaptive-modal-sheet";
import { rankProviderCatalog } from "@/components/provider-catalog-search";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import {
  useAcpProviderCatalog,
  type AcpProviderCatalogItem,
} from "@/hooks/use-acp-provider-catalog";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { ICON_SIZE } from "@/styles/theme";
import type { AddProviderStep } from "./add-provider-step";
import type { ProviderConfigActions } from "./provider-config";

const ThemedPackagePlus = withUnistyles(PackagePlus);
const ThemedSvgXml = withUnistyles(SvgXml);
const registryIcon = (
  <ThemedPackagePlus size={ICON_SIZE.md} uniProps={foregroundIconColorMapping} />
);

/** The registry's providers not added yet, searchable, each with Add. */
export function useRegistryStep({
  serverId,
  actions,
  openWhenCreated,
}: {
  serverId: string;
  actions: ProviderConfigActions;
  openWhenCreated: (creation: Promise<string | null>) => void;
}): AddProviderStep {
  const { t } = useTranslation();
  const { entries: catalog } = useAcpProviderCatalog();
  const { entries: providers } = useProvidersSnapshot(serverId);
  const { addFromCatalog, addingProviderId, creating } = actions;
  const [search, setSearch] = useState("");
  // Each visit starts from an empty search; the field clears when this changes.
  const [visit, setVisit] = useState(0);
  const restart = useCallback(() => {
    setSearch("");
    setVisit((current) => current + 1);
  }, []);

  const available = useMemo(() => {
    const added = new Set(providers?.map((entry) => entry.provider) ?? []);
    return rankProviderCatalog(
      catalog.filter((entry) => !added.has(entry.id)),
      search,
    );
  }, [catalog, providers, search]);

  const handleAdd = useCallback(
    (entry: AcpProviderCatalogItem) => openWhenCreated(addFromCatalog(entry)),
    [addFromCatalog, openWhenCreated],
  );

  const searchField = useMemo<SheetHeaderSearch>(
    () => ({
      onChange: setSearch,
      placeholder: t("providerCatalog.search"),
      resetKey: visit,
      testID: "provider-catalog-search",
    }),
    [visit, t],
  );

  return {
    icon: registryIcon,
    label: t("settings.providers.addKind.registry"),
    search: searchField,
    body: (
      <SettingsCard>
        {available.length === 0 ? (
          <SettingsRow hint={t("providerCatalog.noProviders")} />
        ) : (
          available.map((entry) => (
            <CatalogRow
              key={entry.id}
              entry={entry}
              adding={addingProviderId === entry.id}
              disabled={creating}
              onAdd={handleAdd}
            />
          ))
        )}
      </SettingsCard>
    ),
    restart,
  };
}

function CatalogRow({
  entry,
  adding,
  disabled,
  onAdd,
}: {
  entry: AcpProviderCatalogItem;
  adding: boolean;
  disabled: boolean;
  onAdd: (entry: AcpProviderCatalogItem) => void;
}) {
  const { t } = useTranslation();
  const handleAdd = useCallback(() => onAdd(entry), [entry, onAdd]);
  const icon = useMemo(
    () =>
      entry.iconSvg ? (
        <ThemedSvgXml
          xml={entry.iconSvg}
          width={ICON_SIZE.md}
          height={ICON_SIZE.md}
          uniProps={foregroundIconColorMapping}
        />
      ) : (
        registryIcon
      ),
    [entry.iconSvg],
  );
  return (
    <SettingsRow
      leading={icon}
      label={entry.title}
      hint={entry.description}
      testID={`provider-catalog-row-${entry.id}`}
    >
      <Button
        variant="outline"
        onPress={handleAdd}
        loading={adding}
        disabled={disabled}
        accessibilityLabel={t("providerCatalog.actions.addProvider", { provider: entry.title })}
        testID={`install-provider-${entry.id}`}
      >
        {adding ? t("providerCatalog.actions.adding") : t("providerCatalog.actions.add")}
      </Button>
    </SettingsRow>
  );
}
