import PackagePlus from "lucide-react-native/icons/package-plus";
import { useCallback, useMemo, useRef, useState } from "react";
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
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { AddProviderStep } from "./add-provider-step";
import { useProviderConfigActions } from "./provider-config";

const ThemedPackagePlus = withUnistyles(PackagePlus);
const ThemedSvgXml = withUnistyles(SvgXml);
const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const registryIcon = <ThemedPackagePlus size={ICON_SIZE.md} uniProps={foregroundColorMapping} />;

/** The registry's providers not added yet, searchable, each with Add. */
export function useRegistryStep({
  serverId,
  onAdded,
}: {
  serverId: string;
  /** The provider is in config and listed; open its detail. */
  onAdded: (providerId: string) => void;
}): AddProviderStep {
  const { t } = useTranslation();
  const { entries: catalog } = useAcpProviderCatalog();
  const { entries: providers } = useProvidersSnapshot(serverId);
  const { addFromCatalog, addingProviderId } = useProviderConfigActions(serverId);
  const [search, setSearch] = useState("");
  // Each visit starts from an empty search; the field clears when this changes.
  const [session, setSession] = useState(0);
  // Read when an add finishes, to tell whether the visit it started in is still the current one.
  const sessionRef = useRef(0);
  const reset = useCallback(() => {
    setSearch("");
    sessionRef.current += 1;
    setSession(sessionRef.current);
  }, []);

  const available = useMemo(() => {
    const added = new Set(providers?.map((entry) => entry.provider) ?? []);
    return rankProviderCatalog(
      catalog.filter((entry) => !added.has(entry.id)),
      search,
    );
  }, [catalog, providers, search]);

  const handleAdd = useCallback(
    (entry: AcpProviderCatalogItem) => {
      const startedIn = sessionRef.current;
      void addFromCatalog(entry).then((added) => {
        // Left before the add finished: the provider is added, but the user has moved on.
        if (!added || sessionRef.current !== startedIn) return added;
        reset();
        onAdded(entry.id);
        return added;
      });
    },
    [addFromCatalog, onAdded, reset],
  );

  const searchField = useMemo<SheetHeaderSearch>(
    () => ({
      onChange: setSearch,
      placeholder: t("providerCatalog.search"),
      resetKey: session,
      testID: "provider-catalog-search",
    }),
    [session, t],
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
              disabled={addingProviderId !== null}
              onAdd={handleAdd}
            />
          ))
        )}
      </SettingsCard>
    ),
    reset,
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
          uniProps={foregroundColorMapping}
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
