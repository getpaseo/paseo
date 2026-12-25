import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { ADD_HOST_METHOD_PRESENTATION, getAddHostCapabilities, useAddHost } from "@/hosts/add-host";
import { connectButtonRows, type ConnectAction, type ConnectButton } from "./model";

const TEST_IDS: Record<ConnectAction, string> = {
  direct: "welcome-direct-connection",
  ssh: "welcome-remote-ssh",
  scan: "welcome-scan-qr",
  link: "welcome-paste-pairing-link",
  manual: "welcome-connect-manually",
};

export function ConnectButtons({ onAdded }: { onAdded: (serverId: string) => void }) {
  return (
    <View style={styles.rows}>
      {connectButtonRows(getAddHostCapabilities()).map((row) => (
        <View key={row[0].action} style={styles.row}>
          {row.map((button) => (
            <ConnectButtonView key={button.action} {...button} onAdded={onAdded} />
          ))}
        </View>
      ))}
    </View>
  );
}

function ConnectButtonView({
  action,
  variant,
  onAdded,
}: ConnectButton & { onAdded: (serverId: string) => void }) {
  const { t } = useTranslation();
  const open = useAddHost(
    action === "manual" ? { menu: "manual", onAdded } : { method: action, onAdded },
  );
  const presentation = action === "manual" ? null : ADD_HOST_METHOD_PRESENTATION[action];
  return (
    <Button
      variant={variant}
      leftIcon={presentation?.icon}
      onPress={open}
      style={styles.button}
      testID={TEST_IDS[action]}
    >
      {t(presentation?.titleKey ?? "pairing.connectionMethods.manual.title")}
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  rows: {
    gap: theme.spacing[2],
  },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  // Buttons share a row while their labels fit and stack when they do not. On the web the shares
  // are equal; Yoga has no `max-content`, so native shares only the room the labels leave.
  button: {
    flexGrow: 1,
    _web: { flexBasis: 0, minWidth: "max-content" },
  },
}));
