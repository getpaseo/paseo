import AlertTriangle from "lucide-react-native/icons/triangle-alert";
import CheckCircle2 from "lucide-react-native/icons/circle-check";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Info from "lucide-react-native/icons/info";
import type { TFunction } from "i18next";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  pluginHealthScore,
  pluginHealthTone,
  pluginKnownHealthGrade,
  pluginKnownReviewStatus,
  pluginReviewTone,
  pluginSafeHttpsUrl,
  pluginScorecardGlance,
  type PluginHealthSignal,
  type PluginListing,
  type PluginListingDetail,
  type PluginMeterTone,
  type PluginReviewItem,
} from "@getpaseo/protocol/plugin-registry";
import { SettingsCard } from "@/components/settings";
import { ExternalLink } from "@/components/ui/external-link";
import { PressHighlight } from "@/components/ui/press-highlight";
import { settingsStyles } from "@/styles/settings";
import type { Theme } from "@/styles/theme";
import { formatPluginDate, listingVersion } from "./listing";

const ThemedCheck = withUnistyles(CheckCircle2);
const ThemedInfo = withUnistyles(Info);
const ThemedWarn = withUnistyles(AlertTriangle);
const ThemedChevronRight = withUnistyles(ChevronRight);
const ThemedChevronDown = withUnistyles(ChevronDown);

const successIconMapping = (theme: Theme) => ({ color: theme.colors.statusSuccess });
const warningIconMapping = (theme: Theme) => ({ color: theme.colors.statusWarning });
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });

function segmentFillStyle(tone: PluginMeterTone) {
  if (tone === "success") return styles.segSuccess;
  if (tone === "warning") return styles.segWarning;
  return styles.segDanger;
}

export function SemaphoreBar({ score, tone }: { score: number; tone: PluginMeterTone }) {
  const clamped = Math.max(0, Math.min(4, Math.round(score)));
  const fillStyle = segmentFillStyle(tone);
  return (
    <View style={styles.meter} accessible={false}>
      {[1, 2, 3, 4].map((index) => (
        <View key={index} style={[styles.seg, index <= clamped ? fillStyle : styles.segEmpty]} />
      ))}
    </View>
  );
}

function toneTextStyle(tone: PluginMeterTone) {
  if (tone === "success") return styles.textSuccess;
  if (tone === "warning") return styles.textWarning;
  return styles.textDanger;
}

function healthGradeLabel(grade: string, t: TFunction): string {
  const known = pluginKnownHealthGrade(grade);
  return known ? t(`settings.plugins.gallery.page.scorecard.healthGrades.${known}`) : grade;
}

function reviewStatusLabel(status: string, t: TFunction): string {
  const known = pluginKnownReviewStatus(status);
  return known ? t(`settings.plugins.gallery.page.scorecard.reviewStatuses.${known}`) : status;
}

function signalLabel(signal: PluginHealthSignal, t: TFunction): string {
  switch (signal.id) {
    case "hygiene":
      return t("settings.plugins.gallery.page.scorecard.signals.hygiene");
    case "maintenance":
      return t("settings.plugins.gallery.page.scorecard.signals.maintenance");
    case "responsiveness":
      return t("settings.plugins.gallery.page.scorecard.signals.responsiveness");
    case "adoption":
      return t("settings.plugins.gallery.page.scorecard.signals.adoption");
    default:
      return signal.label ?? signal.id;
  }
}

/**
 * Compact clickable Health & Review glance card in the sidebar (stacked) or mobile header (inline).
 * Returns null when a listing has neither health nor review scorecard data.
 */
export function ScorecardGlanceCard({
  listing,
  detail,
  active,
  inline = false,
  onPress,
}: {
  listing: PluginListing;
  detail?: PluginListingDetail;
  active: boolean;
  inline?: boolean;
  onPress(): void;
}) {
  const { t } = useTranslation();
  const glance = pluginScorecardGlance(listing, detail);
  if (!glance.health && !glance.review) return null;

  if (inline) {
    return (
      <View style={styles.inlineGlanceRow}>
        {glance.health ? (
          <PressHighlight
            accessibilityRole="button"
            onPress={onPress}
            style={[styles.inlineGlanceCard, active && styles.glanceActive]}
            highlightStyle={styles.pressed}
            testID="plugin-glance-health"
          >
            <View style={styles.glanceTop}>
              <Text style={styles.glanceLabel}>
                {t("settings.plugins.gallery.page.scorecard.health")}
              </Text>
              <Text style={[styles.glanceGrade, toneTextStyle(glance.health.tone)]}>
                {healthGradeLabel(glance.health.grade, t)}
              </Text>
            </View>
            <SemaphoreBar score={glance.health.score} tone={glance.health.tone} />
          </PressHighlight>
        ) : null}
        {glance.review ? (
          <PressHighlight
            accessibilityRole="button"
            onPress={onPress}
            style={[styles.inlineGlanceCard, active && styles.glanceActive]}
            highlightStyle={styles.pressed}
            testID="plugin-glance-review"
          >
            <View style={styles.glanceTop}>
              <Text style={styles.glanceLabel}>
                {t("settings.plugins.gallery.page.scorecard.review")}
              </Text>
              <Text style={[styles.glanceGrade, toneTextStyle(glance.review.tone)]}>
                {reviewStatusLabel(glance.review.status, t)}
              </Text>
            </View>
            <SemaphoreBar score={glance.review.score} tone={glance.review.tone} />
          </PressHighlight>
        ) : null}
      </View>
    );
  }

  return (
    <PressHighlight
      accessibilityRole="button"
      onPress={onPress}
      style={[styles.glanceCard, active && styles.glanceActive]}
      highlightStyle={styles.pressed}
      testID="plugin-glance-card"
    >
      {glance.health ? (
        <View style={styles.glanceBlock}>
          <View style={styles.glanceTop}>
            <Text style={styles.glanceLabel}>
              {t("settings.plugins.gallery.page.scorecard.health")}
            </Text>
            <Text style={[styles.glanceGrade, toneTextStyle(glance.health.tone)]}>
              {healthGradeLabel(glance.health.grade, t)}
            </Text>
          </View>
          <SemaphoreBar score={glance.health.score} tone={glance.health.tone} />
        </View>
      ) : null}
      {glance.review ? (
        <View style={styles.glanceBlock}>
          <View style={styles.glanceTop}>
            <Text style={styles.glanceLabel}>
              {t("settings.plugins.gallery.page.scorecard.review")}
            </Text>
            <Text style={[styles.glanceGrade, toneTextStyle(glance.review.tone)]}>
              {reviewStatusLabel(glance.review.status, t)}
            </Text>
          </View>
          <SemaphoreBar score={glance.review.score} tone={glance.review.tone} />
        </View>
      ) : null}
    </PressHighlight>
  );
}

const EXPANDED_STATE = { expanded: true } as const;
const COLLAPSED_STATE = { expanded: false } as const;

function FindingGlyph({ kind }: { kind: "note" | "passed" | "capability" }) {
  if (kind === "passed") return <ThemedCheck size={15} uniProps={successIconMapping} />;
  if (kind === "note") return <ThemedWarn size={15} uniProps={warningIconMapping} />;
  return <ThemedInfo size={15} uniProps={mutedIconMapping} />;
}

function ReviewItemRow({
  item,
  kind,
  first,
}: {
  item: PluginReviewItem;
  kind: "note" | "passed" | "capability";
  first: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((current) => !current), []);
  const expandable = Boolean(item.details);

  const rowInner = (
    <View style={styles.findingLine}>
      <View style={styles.findingIcon}>
        <FindingGlyph kind={kind} />
      </View>
      <View style={styles.findingBody}>
        <Text style={styles.findingText}>
          {item.label ? <Text style={styles.findingLabel}>{item.label}: </Text> : null}
          {item.summary}
        </Text>
        {expandable && expanded ? (
          <View style={styles.findingDrawer}>
            <Text style={styles.findingDrawerText}>{item.details}</Text>
          </View>
        ) : null}
      </View>
      {expandable ? (
        <View style={styles.findingChevron}>
          {expanded ? (
            <ThemedChevronDown size={15} uniProps={mutedIconMapping} />
          ) : (
            <ThemedChevronRight size={15} uniProps={mutedIconMapping} />
          )}
        </View>
      ) : null}
    </View>
  );

  return (
    <View style={[!first && settingsStyles.rowBorder]}>
      {expandable ? (
        <PressHighlight
          accessibilityRole="button"
          accessibilityState={expanded ? EXPANDED_STATE : COLLAPSED_STATE}
          onPress={toggle}
          style={styles.findingRow}
          highlightStyle={styles.pressed}
        >
          {rowInner}
        </PressHighlight>
      ) : (
        <View style={styles.findingRow}>{rowInner}</View>
      )}
    </View>
  );
}

function FindingGroup({
  title,
  items,
  kind,
}: {
  title: string;
  items: readonly PluginReviewItem[];
  kind: "note" | "passed" | "capability";
}) {
  if (items.length === 0) return null;
  return (
    <View style={styles.group}>
      <View style={styles.groupHeader}>
        <Text style={styles.groupTitle}>{title}</Text>
        <View style={[styles.groupPill, kind === "note" && styles.groupPillWarning]}>
          <Text style={[styles.groupCount, kind === "note" && styles.textWarning]}>
            {items.length}
          </Text>
        </View>
      </View>
      <View>
        {items.map((item, index) => (
          <ReviewItemRow key={item.id} item={item} kind={kind} first={index === 0} />
        ))}
      </View>
    </View>
  );
}

export function PluginScorecardTab({
  listing,
  detail,
  reviewPolicyUrl,
}: {
  listing: PluginListing;
  detail?: PluginListingDetail;
  reviewPolicyUrl?: string;
}) {
  const { t } = useTranslation();
  const version = listingVersion(listing) ?? "";
  const health = detail?.health;
  const review = detail?.review;
  const reviewPrUrl = pluginSafeHttpsUrl(review?.reviewUrl);
  const policyHref = pluginSafeHttpsUrl(review?.policyUrl ?? reviewPolicyUrl);

  let reviewSummary: string | undefined;
  if (review) {
    if (review.status === "unreviewed") {
      reviewSummary = t("settings.plugins.gallery.page.scorecard.unreviewedSummary");
    } else if (review.notes.length > 0) {
      reviewSummary = t("settings.plugins.gallery.page.scorecard.notesCount", {
        count: review.notes.length,
        version,
      });
    } else {
      reviewSummary = t("settings.plugins.gallery.page.scorecard.noIssues", { version });
    }
  }

  return (
    <View style={styles.stack}>
      <SettingsCard>
        <View style={styles.noticeRow}>
          <Text style={styles.noticeText}>
            {t("settings.plugins.gallery.page.scorecard.notice", { version })}
          </Text>
          {policyHref ? (
            <ExternalLink
              href={policyHref}
              label={t("settings.plugins.gallery.page.scorecard.reviewPolicy")}
            />
          ) : null}
        </View>
      </SettingsCard>

      {health ? (
        <SettingsCard>
          <View style={styles.cardBody}>
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionTitle}>
                {t("settings.plugins.gallery.page.scorecard.health")}
              </Text>
              <Text style={[styles.sectionGrade, toneTextStyle(pluginHealthTone(health.grade))]}>
                {healthGradeLabel(health.grade, t)}
              </Text>
            </View>
            <Text style={styles.sectionSub}>{health.summary}</Text>
            <View style={styles.meterWrap}>
              <SemaphoreBar
                score={pluginHealthScore(health.grade)}
                tone={pluginHealthTone(health.grade)}
              />
            </View>
            <View style={styles.signals}>
              {health.signals.map((signal, index) => (
                <View
                  key={signal.id}
                  style={[styles.signalRow, index > 0 && settingsStyles.rowBorder]}
                >
                  <Text style={styles.signalKey}>{signalLabel(signal, t)}</Text>
                  <Text style={styles.signalValue}>{signal.summary}</Text>
                </View>
              ))}
            </View>
          </View>
        </SettingsCard>
      ) : null}

      <SettingsCard>
        <View style={styles.cardBody}>
          {review ? (
            <>
              <View style={styles.sectionHeaderRow}>
                <View style={styles.sectionHeader}>
                  <Text style={styles.sectionTitle}>
                    {t("settings.plugins.gallery.page.scorecard.review")}
                  </Text>
                  <Text
                    style={[styles.sectionGrade, toneTextStyle(pluginReviewTone(review.status))]}
                  >
                    {reviewStatusLabel(review.status, t)}
                  </Text>
                </View>
                <View style={styles.reviewMeta}>
                  <Text style={styles.reviewMetaText}>
                    {formatPluginDate(review.reviewedAt ?? listing.reviewedAt)}
                  </Text>
                  {reviewPrUrl ? (
                    <ExternalLink
                      href={reviewPrUrl}
                      label={t("settings.plugins.gallery.page.scorecard.reviewPr")}
                    />
                  ) : null}
                </View>
              </View>
              {reviewSummary ? <Text style={styles.sectionSub}>{reviewSummary}</Text> : null}
              <View style={styles.meterWrap}>
                <SemaphoreBar score={review.score} tone={pluginReviewTone(review.status)} />
              </View>

              <FindingGroup
                title={t("settings.plugins.gallery.page.scorecard.groups.notes")}
                items={review.notes}
                kind="note"
              />
              <FindingGroup
                title={t("settings.plugins.gallery.page.scorecard.groups.passed")}
                items={review.passed}
                kind="passed"
              />
              <FindingGroup
                title={t("settings.plugins.gallery.page.scorecard.groups.capabilities")}
                items={review.capabilities}
                kind="capability"
              />
            </>
          ) : (
            <>
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionTitle}>
                  {t("settings.plugins.gallery.page.scorecard.review")}
                </Text>
              </View>
              <Text style={styles.baselineTitle}>
                {t("settings.plugins.gallery.page.scorecard.baselineTitle", {
                  date: formatPluginDate(listing.reviewedAt),
                })}
              </Text>
              <Text style={styles.sectionSub}>
                {t("settings.plugins.gallery.page.scorecard.baselineBody")}
              </Text>
            </>
          )}
        </View>
      </SettingsCard>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing[4] },
  noticeRow: {
    padding: theme.spacing[4],
    gap: theme.spacing[2],
  },
  noticeText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 18,
  },
  cardBody: { padding: theme.spacing[4] },
  sectionHeaderRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  sectionHeader: { flexDirection: "row", alignItems: "baseline", gap: theme.spacing[2] },
  sectionTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.medium,
  },
  sectionGrade: { fontSize: theme.fontSize.sm, fontWeight: theme.fontWeight.medium },
  reviewMeta: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  reviewMetaText: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  sectionSub: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
  },
  baselineTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    marginTop: theme.spacing[2],
  },
  meterWrap: { marginTop: theme.spacing[3] },
  meter: { flexDirection: "row", gap: theme.spacing[1] },
  seg: { flex: 1, height: 4, borderRadius: theme.borderRadius.full },
  segEmpty: { backgroundColor: theme.colors.surface3 },
  segSuccess: { backgroundColor: theme.colors.statusSuccess },
  segWarning: { backgroundColor: theme.colors.statusWarning },
  segDanger: { backgroundColor: theme.colors.statusDanger },
  textSuccess: { color: theme.colors.statusSuccess },
  textWarning: { color: theme.colors.statusWarning },
  textDanger: { color: theme.colors.statusDanger },
  signals: { marginTop: theme.spacing[4] },
  signalRow: {
    paddingVertical: theme.spacing[3],
    gap: theme.spacing[1],
  },
  signalKey: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  signalValue: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 19,
  },
  group: { marginTop: theme.spacing[6] },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginBottom: theme.spacing[1.5],
  },
  groupTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  groupPill: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.full,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 1,
  },
  groupPillWarning: { backgroundColor: theme.colors.surface2 },
  groupCount: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  findingRow: { paddingVertical: theme.spacing[3] },
  findingLine: { flexDirection: "row", alignItems: "flex-start", gap: theme.spacing[3] },
  findingIcon: { marginTop: 2 },
  findingBody: { flex: 1, minWidth: 0 },
  findingText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 19,
  },
  findingLabel: { color: theme.colors.foreground, fontWeight: theme.fontWeight.medium },
  findingChevron: { marginTop: 2 },
  findingDrawer: {
    marginTop: theme.spacing[2],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface2,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  findingDrawerText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: 18,
  },
  glanceCard: {
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[3.5],
    gap: theme.spacing[3],
  },
  glanceActive: { borderColor: theme.colors.accent },
  glanceBlock: { gap: theme.spacing[1.5] },
  glanceTop: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  glanceLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  glanceGrade: { fontSize: theme.fontSize.sm, fontWeight: theme.fontWeight.medium },
  inlineGlanceRow: { flexDirection: "row", gap: theme.spacing[3] },
  inlineGlanceCard: {
    flex: 1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    padding: theme.spacing[3],
    gap: theme.spacing[1.5],
  },
  pressed: { backgroundColor: theme.colors.surface2 },
}));
