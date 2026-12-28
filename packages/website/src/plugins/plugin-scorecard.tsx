import { useCallback, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Info,
} from "lucide-react";
import {
  pluginHealthScore,
  pluginHealthTone,
  pluginKnownHealthGrade,
  pluginKnownReviewStatus,
  pluginReviewTone,
  pluginScorecardGlance,
  type PluginHealthSignal,
  type PluginMeterTone,
  type PluginReview,
  type PluginReviewItem,
} from "@getpaseo/protocol/plugin-registry";
import { useLocale } from "~/i18n";
import { PluginContentLink } from "./overview";
import { formatPluginDate, type PluginDetail, pluginSafeHttpsUrl, pluginVersion } from "./registry";

const TONE_TEXT: Record<PluginMeterTone, string> = {
  success: "text-accent-text",
  warning: "text-status-warning",
  danger: "text-status-danger",
};

const TONE_BAR: Record<PluginMeterTone, string> = {
  success: "bg-dot-success",
  warning: "bg-dot-warning",
  danger: "bg-dot-danger",
};

function healthGradeLabel(grade: string, t: TFunction): string {
  const known = pluginKnownHealthGrade(grade);
  return known ? t(`plugins.detail.scorecard.healthGrades.${known}`) : grade;
}

function reviewStatusLabel(status: string, t: TFunction): string {
  const known = pluginKnownReviewStatus(status);
  return known ? t(`plugins.detail.scorecard.reviewStatuses.${known}`) : status;
}

export function gradeTextClass(tone: PluginMeterTone): string {
  return TONE_TEXT[tone];
}

export function SemaphoreBar({ score, tone }: { score: number; tone: PluginMeterTone }) {
  const clamped = Math.max(0, Math.min(4, Math.round(score)));
  return (
    <div className="grid grid-cols-4 gap-1" aria-hidden>
      {[1, 2, 3, 4].map((index) => (
        <span
          key={index}
          className={`h-1 rounded-full ${index <= clamped ? TONE_BAR[tone] : "bg-hairline"}`}
        />
      ))}
    </div>
  );
}

/**
 * Clickable Health & Review glance summary for the desktop sidebar or mobile bar above tabs.
 * Renders nothing when a plugin has neither health nor review scorecard data.
 */
export function ScorecardGlanceCard({
  plugin,
  active,
  inline = false,
  onOpenScorecard,
}: {
  plugin: PluginDetail;
  active: boolean;
  inline?: boolean;
  onOpenScorecard(): void;
}) {
  const { t } = useTranslation();
  const glance = pluginScorecardGlance(plugin, plugin);
  if (!glance.health && !glance.review) return null;

  const cardClass = active
    ? "border-accent-text/35 bg-card"
    : "border-hairline bg-card hover:border-hairline-strong";

  if (inline) {
    return (
      <button
        type="button"
        onClick={onOpenScorecard}
        className={`grid w-full gap-3 rounded-xl border p-3.5 text-left transition-colors ${
          glance.health && glance.review ? "grid-cols-2" : "grid-cols-1"
        } ${cardClass}`}
      >
        {glance.health ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-muted-foreground">
                {t("plugins.detail.scorecard.health")}
              </span>
              <span className={`font-medium ${gradeTextClass(glance.health.tone)}`}>
                {healthGradeLabel(glance.health.grade, t)}
              </span>
            </div>
            <SemaphoreBar score={glance.health.score} tone={glance.health.tone} />
          </div>
        ) : null}
        {glance.review ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-muted-foreground">
                {t("plugins.detail.scorecard.review")}
              </span>
              <span className={`font-medium ${gradeTextClass(glance.review.tone)}`}>
                {reviewStatusLabel(glance.review.status, t)}
              </span>
            </div>
            <SemaphoreBar score={glance.review.score} tone={glance.review.tone} />
          </div>
        ) : null}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onOpenScorecard}
      className={`flex w-full flex-col gap-3 rounded-xl border p-3.5 text-left transition-colors ${cardClass}`}
    >
      {glance.health ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-muted-foreground">
              {t("plugins.detail.scorecard.health")}
            </span>
            <span className={`font-medium ${gradeTextClass(glance.health.tone)}`}>
              {healthGradeLabel(glance.health.grade, t)}
            </span>
          </div>
          <SemaphoreBar score={glance.health.score} tone={glance.health.tone} />
        </div>
      ) : null}

      {glance.review ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-muted-foreground">
              {t("plugins.detail.scorecard.review")}
            </span>
            <span className={`font-medium ${gradeTextClass(glance.review.tone)}`}>
              {reviewStatusLabel(glance.review.status, t)}
            </span>
          </div>
          <SemaphoreBar score={glance.review.score} tone={glance.review.tone} />
        </div>
      ) : null}
    </button>
  );
}

function signalLabel(signal: PluginHealthSignal, t: TFunction): string {
  switch (signal.id) {
    case "hygiene":
      return t("plugins.detail.scorecard.signals.hygiene");
    case "maintenance":
      return t("plugins.detail.scorecard.signals.maintenance");
    case "responsiveness":
      return t("plugins.detail.scorecard.signals.responsiveness");
    case "adoption":
      return t("plugins.detail.scorecard.signals.adoption");
    default:
      return signal.label ?? signal.id;
  }
}

function ReviewKindIcon({ kind }: { kind: "note" | "passed" | "capability" }) {
  if (kind === "passed") {
    return <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-accent-text" aria-hidden />;
  }
  if (kind === "note") {
    return <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-dot-warning" aria-hidden />;
  }
  return <Info className="mt-0.5 h-4 w-4 flex-shrink-0 text-extra-muted-foreground" aria-hidden />;
}

function ExpandChevron({ expanded }: { expanded: boolean }) {
  if (expanded) {
    return <ChevronDown className="mt-0.5 h-4 w-4 flex-shrink-0 text-extra-muted-foreground" />;
  }
  return <ChevronRight className="mt-0.5 h-4 w-4 flex-shrink-0 text-extra-muted-foreground" />;
}

function ReviewItemRow({
  item,
  kind,
}: {
  item: PluginReviewItem;
  kind: "note" | "passed" | "capability";
}) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((open) => !open), []);
  const expandable = Boolean(item.details);

  const content = (
    <>
      <ReviewKindIcon kind={kind} />
      <div className="min-w-0 flex-1 text-left text-[13.5px] leading-relaxed text-muted-foreground">
        {item.label ? (
          <>
            <strong className="font-medium text-foreground">{item.label}: </strong>
            {item.summary}
          </>
        ) : (
          item.summary
        )}
      </div>
      {expandable ? <ExpandChevron expanded={expanded} /> : null}
    </>
  );

  return (
    <div className="border-t border-hairline py-2.5 first:border-t-0">
      {expandable ? (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          className="flex w-full items-start gap-2.5 rounded-md text-left transition-colors hover:text-foreground"
        >
          {content}
        </button>
      ) : (
        <div className="flex items-start gap-2.5">{content}</div>
      )}
      {expandable && expanded ? (
        <div className="mt-2 ml-6 rounded-lg border border-hairline bg-surface-subtle px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          {item.details}
        </div>
      ) : null}
    </div>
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
    <div className="mt-6">
      <div className="mb-1.5 flex items-center gap-2">
        <h4 className="text-[13px] font-semibold text-foreground">{title}</h4>
        <span
          className={`rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
            kind === "note"
              ? "bg-dot-warning/15 text-status-warning"
              : "bg-surface-active text-muted-foreground"
          }`}
        >
          {items.length}
        </span>
      </div>
      <div>
        {items.map((item) => (
          <ReviewItemRow key={item.id} item={item} kind={kind} />
        ))}
      </div>
    </div>
  );
}

function reviewSummaryText(review: PluginReview, version: string, t: TFunction): string {
  if (review.status === "unreviewed") return t("plugins.detail.scorecard.unreviewedSummary");
  if (review.notes.length > 0) {
    return t("plugins.detail.scorecard.notesCount", {
      count: review.notes.length,
      version,
    });
  }
  return t("plugins.detail.scorecard.noIssues", { version });
}

function ReviewHeader({ review, fallbackDate }: { review: PluginReview; fallbackDate: string }) {
  const { t } = useTranslation();
  const locale = useLocale();
  const reviewPrUrl = pluginSafeHttpsUrl(review.reviewUrl);
  const reviewedAt = review.reviewedAt ?? fallbackDate;
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <div className="flex items-baseline gap-2.5">
        <h3 className="text-lg font-semibold tracking-tight text-foreground">
          {t("plugins.detail.scorecard.review")}
        </h3>
        <span className={`text-sm font-medium ${gradeTextClass(pluginReviewTone(review.status))}`}>
          {reviewStatusLabel(review.status, t)}
        </span>
      </div>
      <div className="flex items-center gap-2 text-xs text-extra-muted-foreground">
        <span>{formatPluginDate(reviewedAt, locale)}</span>
        {reviewPrUrl ? (
          <>
            <span aria-hidden>·</span>
            <PluginContentLink
              href={reviewPrUrl}
              className="inline-flex items-center gap-1 transition-colors hover:text-foreground"
            >
              {t("plugins.detail.scorecard.reviewPr")}
              <ExternalLink className="h-3 w-3" />
            </PluginContentLink>
          </>
        ) : null}
      </div>
    </div>
  );
}

export function PluginScorecard({
  plugin,
  reviewPolicyUrl,
}: {
  plugin: PluginDetail;
  reviewPolicyUrl?: string;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const version = pluginVersion(plugin);
  const { health, review } = plugin;
  const policyHref = pluginSafeHttpsUrl(review?.policyUrl ?? reviewPolicyUrl);

  return (
    <div className="rounded-2xl border border-hairline bg-card px-5 py-6 sm:px-7">
      <p className="border-b border-hairline pb-5 text-xs leading-relaxed text-extra-muted-foreground">
        {t("plugins.detail.scorecard.notice", { version })}
        {policyHref ? (
          <>
            {" "}
            <PluginContentLink
              href={policyHref}
              className="text-muted-foreground underline underline-offset-2 transition-colors hover:text-foreground"
            >
              {t("plugins.detail.scorecard.reviewPolicy")}
            </PluginContentLink>
          </>
        ) : null}
      </p>

      {health ? (
        <section className="mt-6">
          <div className="flex items-baseline gap-2.5">
            <h3 className="text-lg font-semibold tracking-tight text-foreground">
              {t("plugins.detail.scorecard.health")}
            </h3>
            <span
              className={`text-sm font-medium ${gradeTextClass(pluginHealthTone(health.grade))}`}
            >
              {healthGradeLabel(health.grade, t)}
            </span>
          </div>
          <p className="mt-1 mb-3.5 text-[13px] text-muted-foreground">{health.summary}</p>
          <SemaphoreBar
            score={pluginHealthScore(health.grade)}
            tone={pluginHealthTone(health.grade)}
          />

          <dl className="mt-4 divide-y divide-hairline">
            {health.signals.map((signal) => (
              <div
                key={signal.id}
                className="grid grid-cols-1 gap-1 py-3 text-[13.5px] sm:grid-cols-[140px_1fr] sm:gap-4"
              >
                <dt className="font-medium text-foreground">{signalLabel(signal, t)}</dt>
                <dd className="text-muted-foreground">{signal.summary}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}

      <section className={health ? "mt-8 border-t border-hairline pt-7" : "mt-6"}>
        {review ? (
          <>
            <ReviewHeader review={review} fallbackDate={plugin.reviewedAt} />
            <p className="mt-1 mb-3.5 text-[13px] text-muted-foreground">
              {reviewSummaryText(review, version, t)}
            </p>
            <SemaphoreBar score={review.score} tone={pluginReviewTone(review.status)} />
            <FindingGroup
              title={t("plugins.detail.scorecard.groups.notes")}
              items={review.notes}
              kind="note"
            />
            <FindingGroup
              title={t("plugins.detail.scorecard.groups.passed")}
              items={review.passed}
              kind="passed"
            />
            <FindingGroup
              title={t("plugins.detail.scorecard.groups.capabilities")}
              items={review.capabilities}
              kind="capability"
            />
          </>
        ) : (
          <div>
            <h3 className="text-lg font-semibold tracking-tight text-foreground">
              {t("plugins.detail.scorecard.review")}
            </h3>
            <p className="mt-1.5 text-sm font-medium text-foreground">
              {t("plugins.detail.scorecard.baselineOnlyTitle", {
                date: formatPluginDate(plugin.reviewedAt, locale),
              })}
            </p>
            <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
              {t("plugins.detail.scorecard.baselineOnlyBody")}
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
