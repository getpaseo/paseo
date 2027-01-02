import type { TFunction } from "i18next";
import { formatDuration } from "@/utils/time";

export function getTurnDurationLabel(durationMs: number, t: TFunction): string {
  // A 0ms/unknown duration means the timing was not recorded (e.g. rows imported from an
  // older DB with a single migration timestamp for the whole backlog) — omit the label
  // instead of claiming "Worked for 0s".
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return "";
  }
  return t("message.turnFooter.workedFor", { duration: formatDuration(durationMs) });
}
