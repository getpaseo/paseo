import { useMemo, type ReactNode } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { TEXT_RAIL_INSET } from "@/components/ui/control-geometry";
import { ExternalLink, type ExternalLinkProps } from "@/components/ui/external-link";
import { useIsNestedCard } from "../nested-cards";
import { HeadingControl } from "./heading-control";
import { SettingsHeadingText } from "./settings-heading-text";
import { SettingsInfoTip } from "./settings-info-tip";

/** What a labelled section puts in its header. */
interface SettingsSectionHeading {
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
}

/** A block with no header, such as a search field or an alert over the sections of a page. */
type NoHeading = { [Key in keyof SettingsSectionHeading]?: never };

type SettingsSectionProps = (SettingsSectionHeading | NoHeading) & {
  testID?: string;
  style?: StyleProp<ViewStyle>;
  /**
   * Drops the section's bottom margin. Use when the section is the last child
   * of a SettingsGroup, so the group's own bottom margin owns the trailing gap.
   */
  flush?: boolean;
  children: ReactNode;
};

/**
 * iOS-style grouped settings block: muted label + children stacked with a
 * consistent gap. The single primitive used for every block of a settings page, which is how blocks
 * stay evenly spaced; don't reach for ad-hoc `<Text>` headers or bare margins.
 */
export function SettingsSection(props: SettingsSectionProps) {
  const { testID, style, flush, children } = props;
  const nested = useIsNestedCard();
  const sectionStyle = useMemo(
    () => [nested ? styles.nested : styles.section, flush && !nested ? styles.flush : null, style],
    [flush, nested, style],
  );
  return (
    <View style={sectionStyle} testID={testID}>
      {props.title === undefined ? null : (
        <SectionHeader heading={props} nested={nested} testID={testID} />
      )}
      <View style={styles.content}>{children}</View>
    </View>
  );
}

function SectionHeader({
  heading: { title, leading, info, link, trailing },
  nested,
  testID,
}: {
  heading: SettingsSectionHeading;
  nested: boolean;
  testID?: string;
}) {
  return (
    <View style={[styles.header, nested && styles.nestedHeader]}>
      <View style={styles.titleRow}>
        {leading}
        <SettingsHeadingText>{title}</SettingsHeadingText>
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
  );
}

const styles = StyleSheet.create((theme) => ({
  section: {
    marginBottom: theme.spacing[6],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    marginBottom: theme.spacing[3],
    marginLeft: TEXT_RAIL_INSET,
  },
  // Mirrors the header's marginLeft, so the link's glyph and the title's sit on matching rails.
  link: {
    marginRight: TEXT_RAIL_INSET,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  content: {
    gap: theme.spacing[3],
  },
  flush: {
    marginBottom: 0,
  },
  // Inside a card the rows bring their own padding, and the title shares their rail.
  nested: { marginTop: theme.spacing[2] },
  nestedHeader: { marginLeft: 0, marginBottom: 0 },
}));
