import type { LucideIcon } from "lucide-react-native";
import AlertTriangle from "lucide-react-native/icons/triangle-alert";
import CheckCircle2 from "lucide-react-native/icons/circle-check";
import Info from "lucide-react-native/icons/info";
import XCircle from "lucide-react-native/icons/circle-x";
import X from "lucide-react-native/icons/x";
import { type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { type StyleProp, Text, type TextStyle, View } from "react-native";
import { StyleSheet, useUnistyles, withUnistyles } from "react-native-unistyles";
import {
  ALERT_ICON_SIZE,
  type AlertSize,
  createControlGeometry,
} from "@/components/ui/control-geometry";
import { iconButtonChromeHang, mutedIconColorMapping } from "@/components/ui/icon-button-chrome";
import { paneContentToolbarIconSize, ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { ICON_SIZE } from "@/styles/theme";
import { hexColorWithAlpha } from "@/utils/color";

export type AlertVariant = "default" | "info" | "success" | "warning" | "error";
export type { AlertSize };

export interface AlertProps {
  title?: string;
  description?: ReactNode;
  variant?: AlertVariant;
  size?: AlertSize;
  /** Leads the whole message instead of its first line: larger, and centred on all of its text. */
  icon?: LucideIcon;
  children?: ReactNode;
  /** Shows a close button. The owner of the message clears it. */
  onDismiss?: () => void;
  testID?: string;
}

const ThemedX = withUnistyles(X);

const VARIANT_ICON: Record<Exclude<AlertVariant, "default">, LucideIcon> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: XCircle,
};

export function Alert({
  title,
  description,
  variant = "default",
  size = "md",
  icon: LeadingIcon,
  children,
  onDismiss,
  testID,
}: AlertProps) {
  const { theme } = useUnistyles();
  const accentColor = resolveAccentColor(variant, theme);
  const borderColor =
    variant === "success" || !accentColor
      ? theme.colors.border
      : hexColorWithAlpha(accentColor, 0.5);

  const sized = resolveSizeStyles(size);
  const containerStyle = [styles.container, sized.container, { borderColor }];
  const titleStyle = [styles.title, sized.text, accentColor ? { color: accentColor } : null];
  const iconSize = ALERT_ICON_SIZE[size];

  const variantIcon = useMemo(() => {
    if (variant === "default") return null;
    const Icon = VARIANT_ICON[variant];
    return <Icon size={iconSize} color={accentColor ?? theme.colors.foreground} />;
  }, [variant, theme, accentColor, iconSize]);

  const descriptionContent = renderDescription(description, sized.text);
  const titleContent = title ? <Text style={titleStyle}>{title}</Text> : null;
  const actions = children ? <View style={styles.actions}>{children}</View> : null;

  let leadIcon: ReactNode = null;
  let leadContent: ReactNode;
  let body: ReactNode = null;
  if (LeadingIcon) {
    leadIcon = <LeadingIcon size={ICON_SIZE.lg} color={accentColor ?? theme.colors.foreground} />;
    leadContent = (
      <View style={sized.message}>
        {titleContent}
        {descriptionContent}
        {actions}
      </View>
    );
  } else {
    if (variantIcon) {
      leadIcon = <View style={[styles.iconSlot, sized.iconSlot]}>{variantIcon}</View>;
    }
    leadContent = titleContent ?? descriptionContent;
    const belowLead = titleContent ? descriptionContent : null;
    if (belowLead || actions) {
      body = (
        <View style={variantIcon ? sized.indent : null}>
          {belowLead}
          {actions}
        </View>
      );
    }
  }

  return (
    <View style={containerStyle} testID={testID} accessibilityRole="alert">
      <View style={[styles.lead, sized.lead]}>
        {leadIcon}
        {leadContent ? <View style={styles.leadText}>{leadContent}</View> : null}
        {onDismiss ? (
          <AlertDismissButton
            onPress={onDismiss}
            testID={testID ? `${testID}-dismiss` : undefined}
          />
        ) : null}
      </View>
      {body}
    </View>
  );
}

function renderDescription(description: ReactNode, textStyle: StyleProp<TextStyle>): ReactNode {
  if (description == null || description === "") return null;
  if (typeof description === "string") {
    return <Text style={[styles.description, textStyle]}>{description}</Text>;
  }
  return <View style={styles.descriptionSlot}>{description}</View>;
}

function AlertDismissButton({ onPress, testID }: { onPress: () => void; testID?: string }) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  return (
    <ToolbarButton
      label={t("common.actions.dismiss")}
      onPress={onPress}
      compact={isCompact}
      round
      tooltipSide="top"
      style={styles.dismiss}
      testID={testID}
    >
      <ThemedX size={paneContentToolbarIconSize(isCompact)} uniProps={mutedIconColorMapping} />
    </ToolbarButton>
  );
}

function resolveSizeStyles(size: AlertSize) {
  if (size === "xs") {
    return {
      container: styles.containerXs,
      text: styles.textXs,
      lead: styles.leadXs,
      iconSlot: styles.iconSlotXs,
      indent: styles.indentXs,
      message: styles.messageXs,
    };
  }
  if (size === "sm") {
    return {
      container: styles.containerSm,
      text: styles.textSm,
      lead: styles.leadSm,
      iconSlot: styles.iconSlotSm,
      indent: styles.indentSm,
      message: styles.messageSm,
    };
  }
  if (size === "lg") {
    return {
      container: styles.containerLg,
      text: styles.textLg,
      lead: styles.leadLg,
      iconSlot: styles.iconSlotLg,
      indent: styles.indentLg,
      message: styles.messageLg,
    };
  }
  return {
    container: styles.containerMd,
    text: styles.textMd,
    lead: styles.leadMd,
    iconSlot: styles.iconSlotMd,
    indent: styles.indentMd,
    message: styles.messageMd,
  };
}

function resolveAccentColor(
  variant: AlertVariant,
  theme: ReturnType<typeof useUnistyles>["theme"],
): string | null {
  if (variant === "info") return theme.colors.palette.blue[300];
  if (variant === "success") return theme.colors.statusSuccess;
  if (variant === "warning") return theme.colors.palette.amber[500];
  if (variant === "error") return theme.colors.destructive;
  return null;
}

const styles = StyleSheet.create((theme) => {
  const { alert } = createControlGeometry(theme);

  return {
    container: {
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.border,
      backgroundColor: "transparent",
    },
    containerXs: alert.xs.container,
    containerSm: alert.sm.container,
    containerMd: alert.md.container,
    containerLg: alert.lg.container,
    lead: {
      flexDirection: "row",
      alignItems: "center",
    },
    iconSlot: {
      alignItems: "center",
    },
    // The glyph sits on the content rail; the hitbox hangs into the padding and adds no height.
    dismiss: {
      margin: iconButtonChromeHang("small"),
    },
    leadText: {
      flex: 1,
      minWidth: 0,
    },
    leadXs: alert.xs.lead,
    leadSm: alert.sm.lead,
    leadMd: alert.md.lead,
    leadLg: alert.lg.lead,
    iconSlotXs: alert.xs.iconSlot,
    iconSlotSm: alert.sm.iconSlot,
    iconSlotMd: alert.md.iconSlot,
    iconSlotLg: alert.lg.iconSlot,
    indentXs: alert.xs.indent,
    indentSm: alert.sm.indent,
    indentMd: alert.md.indent,
    indentLg: alert.lg.indent,
    messageXs: alert.xs.message,
    messageSm: alert.sm.message,
    messageMd: alert.md.message,
    messageLg: alert.lg.message,
    textXs: alert.xs.text,
    textSm: alert.sm.text,
    textMd: alert.md.text,
    textLg: alert.lg.text,
    title: {
      color: theme.colors.foreground,
      fontWeight: theme.fontWeight.medium,
    },
    description: {
      color: theme.colors.foregroundMuted,
      fontWeight: theme.fontWeight.normal,
    },
    descriptionSlot: {
      flexShrink: 1,
      minWidth: 0,
      gap: theme.spacing[2],
    },
    actions: {
      flexDirection: "row",
      gap: theme.spacing[2],
      marginTop: theme.spacing[2],
    },
  };
});
