import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { CHAT_COLUMN_RAIL_DATASET } from "@/chat-rail";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { ProviderLoginSheet } from "./provider-login-sheet";

/**
 * Offers the provider's login above the composer when the agent's last turn failed because the
 * provider's login on the host expired. Hidden on hosts that cannot run the login.
 */
export function ProviderLoginCallout({ serverId, agentId }: { serverId: string; agentId: string }) {
  const provider = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
    return agent?.lastErrorAuthRequired ? agent.provider : null;
  });
  const supported = useHostFeature(serverId, "providerLogin");
  if (!provider || !supported) return null;
  return <LoginCallout serverId={serverId} provider={provider} />;
}

function LoginCallout({ serverId, provider }: { serverId: string; provider: string }) {
  const { t } = useTranslation();
  const { entries } = useProvidersSnapshot(serverId);
  const label = entries?.find((entry) => entry.provider === provider)?.label ?? provider;
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  const hide = useCallback(() => setOpen(false), []);
  return (
    <View style={styles.rail} dataSet={CHAT_COLUMN_RAIL_DATASET}>
      <View style={styles.content}>
        <View style={styles.callout} testID="provider-login-callout">
          <Text style={styles.text}>{t("providerLogin.callout", { name: label })}</Text>
          <Button variant="secondary" onPress={show} testID="provider-login-callout-action">
            {t("providerLogin.logIn")}
          </Button>
        </View>
      </View>
      <ProviderLoginSheet
        serverId={serverId}
        provider={provider}
        label={label}
        visible={open}
        onClose={hide}
      />
    </View>
  );
}

// The same shape as the timeline sync error callout above the composer.
const styles = StyleSheet.create((theme) => ({
  rail: {
    width: "100%",
    alignItems: "center",
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[2],
  },
  content: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
  },
  callout: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    flexWrap: "wrap",
    gap: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.statusDanger,
    borderRadius: theme.borderRadius["2xl"],
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
  },
  text: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
