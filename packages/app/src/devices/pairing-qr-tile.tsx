import { Text, View } from "react-native";
import * as QRCode from "qrcode";
import { SvgXml } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useFetchQuery } from "@/data/query";
import type { Theme } from "@/styles/theme";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

/** A white tile holding the QR code for `value`, the same wherever a device is paired. */
export function PairingQrTile({ value }: { value: string }) {
  const { t } = useTranslation();
  const qr = useFetchQuery({
    queryKey: ["daemon-pairing-offer-qr", value],
    queryFn: () => QRCode.toString(value, { type: "svg", errorCorrectionLevel: "M", margin: 1 }),
    enabled: value.length > 0,
    dataShape: "value",
    staleTimeMs: 5 * 60 * 1000,
  });

  let content: React.ReactNode;
  if (qr.data) {
    content = (
      <SvgXml
        xml={qr.data}
        width="100%"
        height="100%"
        accessibilityRole="image"
        accessibilityLabel={t("pairing.device.qrAccessibility")}
      />
    );
  } else if (qr.isError) {
    content = <Text style={styles.hint}>{t("pairing.device.qrUnavailable")}</Text>;
  } else {
    content = <ThemedLoadingSpinner size="small" uniProps={foregroundMutedColorMapping} />;
  }
  return <View style={styles.tile}>{content}</View>;
}

const styles = StyleSheet.create((theme) => ({
  tile: {
    alignSelf: "center",
    alignItems: "center",
    justifyContent: "center",
    width: 224,
    maxWidth: "100%",
    aspectRatio: 1,
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.xl,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.palette.white,
  },
  hint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
