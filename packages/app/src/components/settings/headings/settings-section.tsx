import { AppearanceText as Text } from "@/appearance/text";
import { useMemo, type ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ExternalLink, type ExternalLinkProps } from "@/components/ui/external-link";
import { useIsNestedCard } from "../nested-cards";
import { HeadingControl } from "./heading-control";
import { SettingsInfoTip } from "./settings-info-tip";
import { settingsStyles } from "@/styles/settings";
import { isIOS } from "@/constants/platform";

interface SettingsSectionProps {
  title: string;
  /** An icon before the section title. */
  leading?: ReactNode;
  /**
   * What this section is for. Renders as an info tooltip on the header; a
   * paragraph between the header and the card is wrong (docs/design.md §7).
   */
  info?: ReactNode;
  /**
   * A page outside the app, such as the docs, shown at the header's end as "Label ↗". Its glyph
   * sits as far inside the card's edge as the title does on the other side.
   */
  link?: Pick<ExternalLinkProps, "href" | "label" | "accessibilityLabel" | "tooltip" | "testID">;
  /** An action at the header's end, such as Refresh or Add. A link to a page is `link`. */
  trailing?: ReactNode;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  /**
   * Drops the section's bottom margin. Use when the section is the last child
   * of a SettingsGroup, so the group's own bottom margin owns the trailing gap.
   */
  flush?: boolean;
  children: ReactNode;
}

/**
 * iOS-style grouped settings block: muted label + children stacked with a
 * consistent gap. The single primitive used for every section across settings;
 * don't reach for ad-hoc `<Text>` headers or bare card margins.
 */
export function SettingsSection({
  title,
  leading,
  info,
  link,
  trailing,
  testID,
  style,
  flush,
  children,
}: SettingsSectionProps) {
  const nested = useIsNestedCard();
  const sectionStyle = useMemo(
    () => [
      nested ? styles.nested : settingsStyles.section,
      flush && !nested ? styles.flush : null,
      style,
    ],
    [flush, nested, style],
  );
  return (
    <View style={sectionStyle} testID={testID}>
      <View style={[styles.header, nested && styles.nestedHeader]}>
        <View style={styles.titleRow}>
          {leading}
          <Text
            accessibilityRole={isIOS ? "header" : undefined}
            style={settingsStyles.sectionHeaderTitle}
          >
            {title}
          </Text>
          {info ? (
            <HeadingControl>
              <SettingsInfoTip
                title={title}
                info={info}
                testID={testID ? `${testID}-info` : undefined}
              />
            </HeadingControl>
          ) : null}
        </View>
        {link ? (
          <View style={styles.link}>
            <ExternalLink {...link} />
          </View>
        ) : null}
        <HeadingControl>{trailing}</HeadingControl>
      </View>
      <View style={styles.content}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    marginBottom: isIOS ? theme.spacing[2] : theme.spacing[3],
    marginLeft: isIOS ? theme.spacing[4] : theme.spacing[1],
  },
  // Mirrors the header's marginLeft, so the link's glyph and the title's sit on matching rails.
  link: {
    marginRight: isIOS ? theme.spacing[4] : theme.spacing[1],
  },
  titleRow: {
    flexShrink: isIOS ? 1 : 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  content: {
    gap: isIOS ? theme.spacing[2] : theme.spacing[3],
  },
  flush: {
    marginBottom: 0,
  },
  // Inside a card the rows bring their own padding, and the title shares their rail.
  nested: { marginTop: theme.spacing[2] },
  nestedHeader: { marginLeft: 0, marginBottom: 0 },
}));
