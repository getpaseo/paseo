import { useTranslation } from "react-i18next";
import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Alert } from "@/components/ui/alert";
import type { HostKeyStatus } from "@/ssh/known-hosts";
import type { SshHostKeyInspection } from "@/ssh/tunnel";

/** A host key the user has to look at before the app trusts it. */
export interface UntrustedHostKey extends SshHostKeyInspection {
  status: Exclude<HostKeyStatus, { kind: "trusted" }>;
}

const COPY = {
  unknown: {
    title: "pairing.remoteSsh.hostKey.unknownTitle",
    description: "pairing.remoteSsh.hostKey.unknownDescription",
  },
  changed: {
    title: "pairing.remoteSsh.hostKey.changedTitle",
    description: "pairing.remoteSsh.hostKey.changedDescription",
  },
} as const;

const styles = StyleSheet.create((theme) => ({
  fingerprint: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    color: theme.colors.foreground,
  },
}));

export interface RemoteSshHostKeyAlertProps {
  /** The host as the user typed it, with its port when that is not 22. */
  host: string;
  hostKey: UntrustedHostKey;
}

export function RemoteSshHostKeyAlert({ host, hostKey }: RemoteSshHostKeyAlertProps) {
  const { t } = useTranslation();
  const copy = COPY[hostKey.status.kind];
  const values = { host, algorithm: hostKey.hostKey.algorithm };
  return (
    <Alert
      variant="warning"
      title={t(copy.title)}
      description={t(copy.description, values)}
      testID="remote-ssh-host-key"
    >
      <Text selectable style={styles.fingerprint} testID="remote-ssh-host-key-fingerprint">
        {`SHA256:${hostKey.hostKey.fingerprint}`}
      </Text>
    </Alert>
  );
}

export function isUntrustedHostKey(
  inspection: SshHostKeyInspection,
): inspection is UntrustedHostKey {
  return inspection.status.kind !== "trusted";
}
