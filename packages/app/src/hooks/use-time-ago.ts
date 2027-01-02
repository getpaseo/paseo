import { useEffect, useState, useSyncExternalStore } from "react";
import { i18n } from "@/i18n/i18next";
import { subscribeToRelativeTimeTick, type TickResolution } from "@/utils/relative-time-ticker";
import { describeCompactTimeAgo, describeTimeAgo, type RelativeTimeLabel } from "@/utils/time";

/** A prose relative timestamp ("5m ago") that keeps itself current. See `useCompactTimeAgo`. */
export function useTimeAgo(date: Date | null): string {
  return useRelativeTimeLabel(date, describeTimeAgo);
}

/**
 * A compact relative timestamp that keeps itself current.
 *
 * Call this from the smallest component that renders the text. The state lives there, so a tick
 * re-renders one `<Text>` and nothing above it — the row, the list, and the sidebar are never
 * involved.
 *
 * Two things keep the cost near zero:
 *
 * - **Ticking is not re-rendering.** A tick recomputes the label and only sets state if the
 *   string actually changed. A row reading "3d" is woken hourly and re-renders roughly once a
 *   day, when it becomes "4d".
 * - **The tier follows the label.** As a timestamp ages the label changes more slowly, so the
 *   subscription moves to a slower tier; past a week it unsubscribes for good, because a date
 *   never changes again.
 */
export function useCompactTimeAgo(date: Date | null): string {
  return useRelativeTimeLabel(date, describeCompactTimeAgo);
}

/** The app language, so a language change rewrites a label that is already on screen. */
function subscribeToLanguage(onChange: () => void): () => void {
  i18n.on("languageChanged", onChange);
  return () => {
    i18n.off("languageChanged", onChange);
  };
}

function getLanguage(): string {
  return i18n.resolvedLanguage ?? "en";
}

function useRelativeTimeLabel(
  date: Date | null,
  describe: (date: Date) => RelativeTimeLabel,
): string {
  const language = useSyncExternalStore(subscribeToLanguage, getLanguage);
  // Keyed on the instant, not the Date object: the store parses a fresh Date on every payload, so
  // depending on identity would tear down and rebuild the subscription for an unchanged time.
  const time = date === null ? null : date.getTime();
  // The label remembers which instant and language it describes. When a row is handed another
  // time, as a recycled list row is, the first render describes the new time instead of painting
  // the old one.
  const [ticked, setTicked] = useState(() => ({
    time,
    language,
    label: describeTime(time, describe),
  }));
  const label =
    ticked.time === time && ticked.language === language
      ? ticked.label
      : describeTime(time, describe);

  useEffect(() => {
    if (time === null) {
      setTicked(sameLabel(time, language, ""));
      return undefined;
    }

    const source = new Date(time);
    let current = describe(source);
    setTicked(sameLabel(time, language, current.label));

    let unsubscribe: (() => void) | null = null;

    const handleTick = () => {
      const next = describe(source);
      if (next.label !== current.label) {
        setTicked({ time, language, label: next.label });
      }
      if (next.resolution !== current.resolution) {
        // Aged into a slower tier — or out of them entirely.
        current = next;
        unsubscribe?.();
        unsubscribe = null;
        attach();
        return;
      }
      current = next;
    };

    const attach = () => {
      if (current.resolution === "static") return;
      unsubscribe = subscribeToRelativeTimeTick(current.resolution as TickResolution, handleTick);
    };

    attach();
    return () => {
      unsubscribe?.();
    };
  }, [time, language, describe]);

  return label;
}

function describeTime(time: number | null, describe: (date: Date) => RelativeTimeLabel): string {
  return time === null ? "" : describe(new Date(time)).label;
}

/** Keeps the state object when it already says this, so a mount does not re-render for nothing. */
function sameLabel(time: number | null, language: string, label: string) {
  return (previous: { time: number | null; language: string; label: string }) =>
    previous.time === time && previous.language === language && previous.label === label
      ? previous
      : { time, language, label };
}
