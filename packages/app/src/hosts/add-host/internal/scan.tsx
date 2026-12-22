import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { CameraView, useCameraPermissions } from "expo-camera";
import type { BarcodeScanningResult, BarcodeSettings } from "expo-camera";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { describeWrongHostLink, linkHostName } from "./direct-connection";
import type { PairingHostScope } from "./model";
import { openPairScan, type PairScanState } from "./pair-scan-model";
import { getIsElectron, isWeb } from "@/constants/platform";
import { resolveHostRefusal } from "@/hosts/host-refusal";
import { HostRefusalBody } from "@/hosts/host-refusal-body";
import { PairLinkModal } from "./pair-link-modal";
import { Button } from "@/components/ui/button";

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  body: {
    flex: 1,
    paddingHorizontal: theme.spacing[6],
  },
  cameraWrap: {
    flex: 1,
    overflow: "hidden",
    borderRadius: theme.borderRadius.xl,
    backgroundColor: theme.colors.surface2,
  },
  camera: {
    flex: 1,
  },
  overlay: {
    ...StyleSheet.absoluteFill,
    justifyContent: "center",
    alignItems: "center",
  },
  scanFrame: {
    width: 260,
    height: 260,
  },
  corner: {
    position: "absolute",
    width: 36,
    height: 36,
    borderColor: theme.colors.accent,
  },
  cornerTL: {
    left: 0,
    top: 0,
    borderLeftWidth: 4,
    borderTopWidth: 4,
    borderTopLeftRadius: 12,
  },
  cornerTR: {
    right: 0,
    top: 0,
    borderRightWidth: 4,
    borderTopWidth: 4,
    borderTopRightRadius: 12,
  },
  cornerBL: {
    left: 0,
    bottom: 0,
    borderLeftWidth: 4,
    borderBottomWidth: 4,
    borderBottomLeftRadius: 12,
  },
  cornerBR: {
    right: 0,
    bottom: 0,
    borderRightWidth: 4,
    borderBottomWidth: 4,
    borderBottomRightRadius: 12,
  },
  scanAgainButton: {
    marginTop: theme.spacing[6],
  },
  helperText: {
    marginTop: theme.spacing[6],
    color: theme.colors.foregroundMuted,
    textAlign: "center",
    fontSize: theme.fontSize.base,
  },
  refusalBox: {
    marginTop: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
    alignItems: "center",
    gap: theme.spacing[1],
  },
  permissionCard: {
    marginTop: theme.spacing[6],
    padding: theme.spacing[6],
    borderRadius: theme.borderRadius.xl,
    backgroundColor: theme.colors.surface2,
    gap: theme.spacing[4],
  },
  permissionTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  permissionBody: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  permissionButton: {
    alignSelf: "flex-start",
    paddingHorizontal: theme.spacing[6],
    paddingVertical: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.palette.blue[500],
  },
  permissionButtonText: {
    color: theme.colors.palette.white,
    fontWeight: theme.fontWeight.semibold,
  },
}));

export function PairScanContent({
  scope,
  onConnected,
  onClose,
}: {
  scope?: PairingHostScope;
  onConnected: (serverId: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();

  const [scan] = useState(() =>
    openPairScan({
      importConnectionLink: (link) => getHostRuntimeStore().importConnectionLink(link, scope),
      onConnected,
    }),
  );
  const scanState = useSyncExternalStore(scan.subscribe, scan.getState, scan.getState);
  useEffect(() => () => scan.close(), [scan]);

  useEffect(() => {
    if (isWeb) return;
    if (permission && permission.granted) return;
    void requestPermission().catch(() => undefined);
  }, [permission, requestPermission]);

  const handleScan = useCallback(
    (result: BarcodeScanningResult) =>
      scan.scan(typeof result.data === "string" ? result.data : ""),
    [scan],
  );

  const savePasswordPairing = useCallback(
    ({ serverId }: { serverId: string }) => onConnected(serverId),
    [onConnected],
  );
  const handleRequestPermission = useCallback(() => {
    void requestPermission();
  }, [requestPermission]);

  const bodyStyle = useMemo(
    () => [styles.body, { paddingBottom: insets.bottom + 24 }],
    [insets.bottom],
  );

  if (isWeb) {
    return (
      <View style={styles.container}>
        <View style={bodyStyle}>
          <View style={styles.permissionCard}>
            <Text style={styles.permissionTitle}>{t("pairing.scan.webUnavailableTitle")}</Text>
            <Text style={styles.permissionBody}>{t("pairing.scan.webUnavailableBody")}</Text>
            <Button style={styles.permissionButton} onPress={onClose}>
              <Text style={styles.permissionButtonText}>{t("common.actions.back")}</Text>
            </Button>
          </View>
        </View>
      </View>
    );
  }

  const granted = Boolean(permission?.granted);

  return (
    <View style={styles.container}>
      <View style={bodyStyle}>
        {!granted ? (
          <View style={styles.permissionCard}>
            <Text style={styles.permissionTitle}>{t("pairing.scan.cameraPermissionTitle")}</Text>
            <Text style={styles.permissionBody}>{t("pairing.scan.cameraPermissionBody")}</Text>
            <Button style={styles.permissionButton} onPress={handleRequestPermission}>
              <Text style={styles.permissionButtonText}>{t("pairing.scan.grantPermission")}</Text>
            </Button>
          </View>
        ) : (
          <View style={styles.cameraWrap}>
            <CameraView
              style={styles.camera}
              facing="back"
              barcodeScannerSettings={BARCODE_SCANNER_SETTINGS}
              onBarcodeScanned={handleScan}
            />
            <View style={styles.overlay} pointerEvents="box-none">
              <View style={styles.scanFrame}>
                <View style={[styles.corner, styles.cornerTL]} />
                <View style={[styles.corner, styles.cornerTR]} />
                <View style={[styles.corner, styles.cornerBL]} />
                <View style={[styles.corner, styles.cornerBR]} />
              </View>
              {scanState.status === "pairing" ? (
                <Text style={styles.helperText}>{t("pairing.scan.pairing")}</Text>
              ) : null}
              <PairScanStoppedError scanState={scanState} scope={scope} />
              {scanState.status === "stopped" ? (
                <Button
                  style={styles.scanAgainButton}
                  onPress={scan.scanAgain}
                  testID="pair-scan-again"
                >
                  {t("pairing.connectionMethods.scanQr.title")}
                </Button>
              ) : null}
            </View>
          </View>
        )}
      </View>
      <PairLinkModal
        visible={scanState.status === "passwordRequired"}
        resume={scanState.status === "passwordRequired" ? scanState.resume : undefined}
        scope={scope}
        onClose={scan.closePassword}
        onSaved={savePasswordPairing}
      />
    </View>
  );
}

const BARCODE_SCANNER_SETTINGS: BarcodeSettings = { barcodeTypes: ["qr"] };

function PairScanStoppedError({
  scanState,
  scope,
}: {
  scanState: PairScanState;
  scope?: PairingHostScope;
}) {
  const { t } = useTranslation();
  const hosts = useHosts();
  if (scanState.status !== "stopped") return null;
  if (scanState.helloRejection) {
    const presentation = resolveHostRefusal({
      rejection: scanState.helloRejection,
      hostName: scope?.hostLabel ?? linkHostName(scanState.link ?? "", hosts, t),
      t,
      canUpdateApp: getIsElectron(),
      canScanQr: !isWeb,
    });
    return (
      <View style={styles.refusalBox} testID="pair-scan-refusal">
        <Text style={styles.helperText}>{presentation.title}</Text>
        <HostRefusalBody
          presentation={presentation}
          centered
          numberOfLines={3}
          testIDPrefix="pair-scan-refusal"
        />
      </View>
    );
  }
  const message = scanState.wrongHost
    ? describeWrongHostLink({
        serverId: scanState.wrongHost.serverId,
        hostLabel: scope?.hostLabel ?? t("pairing.unknownHost"),
        hosts,
        t,
      })
    : scanState.error;
  if (!message) return null;
  return (
    <Text style={styles.helperText} dataDetectorType="none">
      {message}
    </Text>
  );
}
