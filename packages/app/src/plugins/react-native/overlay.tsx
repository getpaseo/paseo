import { ActionScope } from "@/actions";
import { Modal } from "@/components/ui/modal";
import { PressHighlight } from "@/components/ui/press-highlight";
import { isWeb } from "@/constants/platform";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import type { OverlayProps } from "@getpaseo/plugin/client/react-native";
import { useCallback } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Platform, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

export function Overlay({
  open,
  onClose,
  backdrop = "dim",
  accessibilityLabel,
  children,
}: OverlayProps) {
  const { t } = useTranslation();
  const layer = useGlobalOverlayLayer("modal", open);
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      onClose();
      return true;
    },
    [onClose],
  );
  const overlay = useOverlayRegistration({
    keys: ["Escape"],
    active: open,
    layer,
    onKeyDown: handleKeyDown,
  });
  const content = (
    <>
      <PressHighlight
        testID="plugin-overlay-backdrop"
        accessibilityLabel={t("common.actions.dismiss")}
        focusable={false}
        style={backdrop === "dim" ? styles.scrim : styles.fill}
        onPress={onClose}
      />
      <View pointerEvents="box-none" style={styles.fill}>
        {children}
      </View>
    </>
  );

  if (isWeb) {
    if (!open) return null;
    return createPortal(
      <OverlayLayerProvider layer={layer}>
        <View
          ref={overlay.ref}
          role="dialog"
          aria-modal
          aria-label={accessibilityLabel}
          tabIndex={-1}
          style={[styles.webRoot, { zIndex: layer }]}
        >
          <ActionScope activation={overlay.actionScope}>{content}</ActionScope>
        </View>
      </OverlayLayerProvider>,
      getOverlayRoot(),
    );
  }

  return (
    <Modal
      visible={open}
      transparent
      animationType={backdrop === "dim" ? "fade" : "none"}
      statusBarTranslucent={Platform.OS === "android"}
      onRequestClose={onClose}
    >
      <View style={styles.fill} accessibilityViewIsModal accessibilityLabel={accessibilityLabel}>
        {content}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFillObject },
  scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: "rgba(0,0,0,0.55)" },
  webRoot: { ...StyleSheet.absoluteFillObject, pointerEvents: "auto" },
});
