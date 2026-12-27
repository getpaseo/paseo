import { Button, Divider, Host, Image, Menu } from "@expo/ui/swift-ui";
import {
  accessibilityIdentifier,
  accessibilityLabel,
  buttonStyle,
  contentShape,
  disabled,
  frame,
  menuIndicator,
  menuStyle,
  shapes,
} from "@expo/ui/swift-ui/modifiers";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ContextWindowMeter } from "@/components/context-window-meter";
import { TOOLBAR_CONTROL_SIZES, TOOLBAR_DISC_SIZES } from "@/components/ui/control-geometry";
import type { Theme } from "@/styles/theme";
import type { PhoneComposerMenuProps } from "./phone-composer-menu";

const ThemedHost = withUnistyles(Host);
const hostTheme = (theme: Theme) => ({
  colorScheme: theme.colorScheme,
  seedColor: theme.colors.foreground,
});
const targetSize = TOOLBAR_CONTROL_SIZES.touch;
const discSize = TOOLBAR_DISC_SIZES.touch;

const addIcon = (
  <Image
    systemName="plus"
    size={18}
    modifiers={[frame({ width: targetSize, height: targetSize }), contentShape(shapes.rectangle())]}
  />
);

function attachmentSymbol(id: string) {
  switch (id) {
    case "image":
      return "photo";
    case "paste-image":
      return "doc.on.clipboard";
    case "file":
      return "doc";
    case "github":
      return "link";
    default:
      return "puzzlepiece.extension";
  }
}

export function PhoneComposerMenu({
  anchorRef,
  items,
  attachmentsDisabled,
  usage,
}: PhoneComposerMenuProps) {
  const { t } = useTranslation();

  const renderMenu = useCallback(
    (openUsage?: () => void, usageLabel?: string) => {
      return (
        <View ref={anchorRef} collapsable={false} style={styles.anchor}>
          <View pointerEvents="none" style={styles.disc} />
          <ThemedHost uniProps={hostTheme} ignoreSafeArea="all" style={styles.host}>
            <Menu
              label={addIcon}
              modifiers={[
                menuStyle("button"),
                buttonStyle("plain"),
                menuIndicator("hidden"),
                accessibilityIdentifier("message-input-attach-button"),
                accessibilityLabel(
                  openUsage
                    ? `${t("composer.input.addAttachment")}, ${t("contextWindow.title")}`
                    : t("composer.input.addAttachment"),
                ),
                disabled(attachmentsDisabled && !openUsage),
              ]}
            >
              {items.map((item) => (
                <Button
                  key={item.id}
                  label={item.label}
                  systemImage={attachmentSymbol(item.id)}
                  onPress={item.onSelect}
                  modifiers={[
                    disabled(attachmentsDisabled || Boolean(item.disabled)),
                    accessibilityIdentifier(`message-input-attachment-menu-item-${item.id}`),
                  ]}
                />
              ))}
              {openUsage ? <Divider /> : null}
              {openUsage ? (
                <Button
                  label={usageLabel}
                  systemImage="chart.pie"
                  onPress={openUsage}
                  modifiers={[accessibilityIdentifier("context-window-meter")]}
                />
              ) : null}
            </Menu>
          </ThemedHost>
        </View>
      );
    },
    [anchorRef, items, attachmentsDisabled, t],
  );

  return usage ? <ContextWindowMeter {...usage} renderCompactTrigger={renderMenu} /> : renderMenu();
}

const styles = StyleSheet.create((theme) => ({
  anchor: { width: targetSize, height: targetSize, alignItems: "center", justifyContent: "center" },
  host: { width: targetSize, height: targetSize },
  disc: {
    position: "absolute",
    width: discSize,
    height: discSize,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.interactionHighlight,
  },
}));
