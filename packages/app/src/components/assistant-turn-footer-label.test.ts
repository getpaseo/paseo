import { describe, expect, it } from "vitest";

import { i18n } from "@/i18n/i18next";
import { getTurnDurationLabel, getTurnFooterLabels } from "./assistant-turn-footer-label";
import { DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings";
import { formatMessageTimestamp } from "@/utils/time";

describe("getTurnDurationLabel", () => {
  it("says how long the turn worked", () => {
    expect(getTurnDurationLabel(14_000, i18n.t)).toBe("Worked for 14s");
  });

  it("reads in the active app language", async () => {
    await i18n.changeLanguage("fr");
    try {
      expect(getTurnDurationLabel(14_000, i18n.t)).toBe("A travaillé pendant 14s");
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});

describe("getTurnFooterLabels", () => {
  const now = new Date(2026, 10, 8, 18, 0);
  const completedAt = new Date(2026, 10, 8, 15, 1);
  const durationMs = (60 + 43) * 60_000;
  const base = { completedAt, durationMs, t: i18n.t, now };
  // The clock format follows the machine's locale, so compare against the shared formatter.
  const time = formatMessageTimestamp(completedAt, now);

  it("defaults to the end time with the duration", () => {
    expect(DEFAULT_CLIENT_SETTINGS.turnFooterTiming).toBe("timeAndDuration");
    const { primary, alternate } = getTurnFooterLabels({ ...base, timing: "timeAndDuration" });
    expect(primary).toBe(`${time} · 1h 43m`);
    expect(alternate).toBe("");
  });

  it("shows the end time and reveals the duration with timeOnly", () => {
    const { primary, alternate } = getTurnFooterLabels({ ...base, timing: "timeOnly" });
    expect(primary).toBe(time);
    expect(alternate).toBe("Worked for 1h 43m");
  });

  it("shows the duration and reveals the end time with durationOnly", () => {
    const { primary, alternate } = getTurnFooterLabels({ ...base, timing: "durationOnly" });
    expect(primary).toBe("Worked for 1h 43m");
    expect(alternate).toBe(time);
  });

  it.each(["timeAndDuration", "timeOnly", "durationOnly"] as const)(
    "falls back to the one known fact with %s",
    (timing) => {
      expect(getTurnFooterLabels({ ...base, timing, completedAt: undefined })).toEqual({
        primary: "Worked for 1h 43m",
        alternate: "",
      });
      expect(getTurnFooterLabels({ ...base, timing, durationMs: null })).toEqual({
        primary: time,
        alternate: "",
      });
    },
  );

  it("reads the combined label in the active app language", async () => {
    await i18n.changeLanguage("ja");
    try {
      const { primary } = getTurnFooterLabels({ ...base, timing: "timeAndDuration" });
      expect(primary).toContain(" · 1h 43m");
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});
