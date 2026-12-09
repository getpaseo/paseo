import type { TFunction } from "i18next";
import type { TurnFooterTiming } from "@/hooks/use-settings";
import { formatDuration, formatMessageTimestamp } from "@/utils/time";

export function getTurnDurationLabel(durationMs: number, t: TFunction): string {
  return t("message.turnFooter.workedFor", { duration: formatDuration(durationMs) });
}

export interface TurnFooterLabelInput {
  timing: TurnFooterTiming;
  completedAt?: Date;
  durationMs?: number | null;
  t: TFunction;
  now?: Date;
}

export interface TurnFooterLabels {
  /** Always visible. Empty when the turn has neither a duration nor an end time. */
  primary: string;
  /** Revealed on hover or press. Empty when there is nothing more to reveal. */
  alternate: string;
}

/**
 * Text of the footer under a finished assistant turn.
 * "timeAndDuration" reads "3:01 PM · 1h 43m"; the other two show one fact and reveal the other.
 * A turn missing one fact shows the other, whatever the setting.
 */
export function getTurnFooterLabels(input: TurnFooterLabelInput): TurnFooterLabels {
  const { timing, completedAt, durationMs, t, now } = input;
  const hasDuration = durationMs !== undefined && durationMs !== null;
  const durationLabel = hasDuration ? getTurnDurationLabel(durationMs, t) : "";
  const timeLabel = completedAt ? formatMessageTimestamp(completedAt, now) : "";

  if (!durationLabel || !timeLabel) {
    return { primary: durationLabel || timeLabel, alternate: "" };
  }
  if (timing === "timeAndDuration") {
    return {
      primary: t("message.turnFooter.timeAndDuration", {
        time: timeLabel,
        duration: formatDuration(durationMs as number),
      }),
      alternate: "",
    };
  }
  if (timing === "timeOnly") {
    return { primary: timeLabel, alternate: durationLabel };
  }
  return { primary: durationLabel, alternate: timeLabel };
}
