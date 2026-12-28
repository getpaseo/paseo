import { useCallback, useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import { SettingsInfoTip } from "@/components/settings/headings/settings-info-tip";
import { DropdownMenuHint, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { LoadingSpinner } from "@/components/ui/loading-spinner";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ThemedRotateCw = withUnistyles(RotateCw);

const LOADING_ICON = <ThemedLoadingSpinner size={14} uniProps={mutedIconColorMapping} />;
const RETRY_ICON = <ThemedRotateCw size={14} uniProps={mutedIconColorMapping} />;

/** Where the host's tunnel providers stand: still loading, failed to load, or listed. */
export type TunnelProvidersLoad =
  | { status: "loading" }
  | { status: "error"; message: string | null }
  | { status: "ready"; providers: readonly TunnelProviderInfo[] };

interface TunnelProviderMenuItemsProps {
  load: TunnelProvidersLoad;
  onRetry(): void;
  onSelect(providerId: string): void;
  /** Holds every provider while a tunnel is opening. */
  disabled?: boolean;
  /** Whether choosing a provider ends the menu. A menu that shows the tunnel's progress stays open. */
  closeOnSelect?: boolean;
  /** Prefix for the items: `-loading`, `-retry`, and `-provider-<id>`. */
  testID: string;
}

/**
 * The tunnel providers as menu items, for any menu that opens a tunnel. A provider that cannot
 * run on this host is listed but disabled, with its reason and fix behind an info tip.
 */
export function TunnelProviderMenuItems({
  load,
  onRetry,
  onSelect,
  disabled = false,
  closeOnSelect = true,
  testID,
}: TunnelProviderMenuItemsProps): ReactElement {
  const { t } = useTranslation();

  if (load.status === "loading") {
    return (
      <DropdownMenuItem disabled leading={LOADING_ICON} testID={`${testID}-loading`}>
        {t("tunnels.loadingProviders")}
      </DropdownMenuItem>
    );
  }

  if (load.status === "error") {
    return (
      <DropdownMenuItem
        leading={RETRY_ICON}
        description={load.message ?? undefined}
        closeOnSelect={false}
        onSelect={onRetry}
        testID={`${testID}-retry`}
      >
        {t("tunnels.retry")}
      </DropdownMenuItem>
    );
  }

  if (load.providers.length === 0) {
    return <DropdownMenuHint>{t("tunnels.noProviders")}</DropdownMenuHint>;
  }

  return (
    <>
      {load.providers.map((provider) => (
        <TunnelProviderOption
          key={provider.id}
          provider={provider}
          disabled={disabled}
          closeOnSelect={closeOnSelect}
          onSelect={onSelect}
          testID={`${testID}-provider-${provider.id}`}
        />
      ))}
    </>
  );
}

function providerDetail(provider: TunnelProviderInfo): string | null {
  const { availability } = provider;
  if (availability.status === "available") {
    return provider.description ?? availability.detail ?? null;
  }
  return availability.fixHint
    ? `${availability.reason}\n${availability.fixHint}`
    : availability.reason;
}

/**
 * One provider: its name, and for one that cannot run, a short status. Everything longer, such as
 * what the provider does, why it is unavailable and how to fix it, sits behind the info tip, so
 * the menu stays a narrow list of names.
 */
function TunnelProviderOption({
  provider,
  disabled,
  closeOnSelect,
  onSelect,
  testID,
}: {
  provider: TunnelProviderInfo;
  disabled: boolean;
  closeOnSelect: boolean;
  onSelect(providerId: string): void;
  testID: string;
}): ReactElement {
  const { t } = useTranslation();
  const available = provider.availability.status === "available";
  const detail = providerDetail(provider);
  const handleSelect = useCallback(() => onSelect(provider.id), [onSelect, provider.id]);

  const trailing = useMemo(() => {
    if (available && !detail) return null;
    return (
      <View style={styles.trailing}>
        {available ? null : (
          <Text style={styles.status} numberOfLines={1}>
            {t("tunnels.unavailable")}
          </Text>
        )}
        {detail ? (
          <SettingsInfoTip title={provider.label} info={detail} testID={`${testID}-info`} />
        ) : null}
      </View>
    );
  }, [available, detail, provider.label, t, testID]);

  return (
    <DropdownMenuItem
      disabled={!available || disabled}
      trailing={trailing}
      closeOnSelect={closeOnSelect}
      onSelect={handleSelect}
      testID={testID}
    >
      {provider.label}
    </DropdownMenuItem>
  );
}

const styles = StyleSheet.create((theme) => ({
  trailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  status: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
