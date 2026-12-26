import { z } from "zod";
import { displayPercent, resolveUsageSnapshot } from "./model";
import type { UsageReportEntry } from "./types";

/** Whether percentages read as the share used or the share left. */
export type UsageDisplayAs = "used" | "remaining";

/** A window the user pinned to the sidebar Usage item. */
export interface UsageWindowPin {
  sourceId: string;
  windowId: string;
}

/** A balance the user pinned to the sidebar Usage item. */
export interface UsageBalancePin {
  sourceId: string;
  balanceId: string;
}

/**
 * What the user pinned to the sidebar Usage item. It matches every account of the source. A window
 * and a balance can share an id, so the field name says which one is pinned.
 */
export type UsagePin = UsageWindowPin | UsageBalancePin;

/** Device-local. `pins` is in selection order. */
export interface UsagePreferences {
  displayAs: UsageDisplayAs;
  /** null follows source defaults; an array is the user's selection, including none. */
  pins: UsagePin[] | null;
  /** The host the user picked to show usage for; null until they pick one. */
  serverId: string | null;
  /** Report IDs the user arranged, in their order. Shared by every host. */
  cardOrder: string[];
  /** Explicit per-report visibility overrides; absent IDs follow the host's `defaultEnabled` hint. */
  cardVisibility: Record<string, boolean>;
}

export const DEFAULT_USAGE_PREFERENCES: UsagePreferences = {
  displayAs: "used",
  pins: null,
  serverId: null,
  cardOrder: [],
  cardVisibility: {},
};

const pinsSchema = z.array(
  z.union([
    z.object({ sourceId: z.string(), windowId: z.string() }),
    z.object({ sourceId: z.string(), balanceId: z.string() }),
  ]),
);
const reportIdsSchema = z.array(z.string()).optional().catch(undefined);
const cardVisibilitySchema = z.record(z.string(), z.boolean()).optional().catch(undefined);

export const UsagePreferencesSchema = z
  .object({
    displayAs: z.enum(["used", "remaining"]).catch("used"),
    pins: pinsSchema.nullable().optional().catch(null),
    // COMPAT(usagePinSelection): added in v0.11, remove after 2027-04-02.
    // Old [] meant defaults. Read it only when the new selection is absent.
    pinned: pinsSchema.optional().catch([]),
    serverId: z.string().nullable().catch(null),
    cardOrder: reportIdsSchema,
    cardVisibility: cardVisibilitySchema,
    // COMPAT(usageCardsOff): replaced by cardVisibility in v0.18, remove after 2027-05-22.
    cardsOff: reportIdsSchema,
  })
  .transform(
    ({
      displayAs,
      pins,
      pinned,
      serverId,
      cardOrder,
      cardVisibility,
      cardsOff,
    }): UsagePreferences => {
      const legacyPins = pinned && pinned.length > 0 ? pinned : null;
      const legacyVisibility =
        cardsOff && cardsOff.length > 0
          ? Object.fromEntries(cardsOff.map((id) => [id, false] as const))
          : {};
      return {
        displayAs,
        pins: pins === undefined ? legacyPins : pins,
        serverId,
        cardOrder: cardOrder ?? [],
        cardVisibility: cardVisibility ?? legacyVisibility,
      };
    },
  )
  .catch(DEFAULT_USAGE_PREFERENCES);

function isWindowPin(pin: UsagePin): pin is UsageWindowPin {
  return "windowId" in pin;
}

export function sameUsagePin(a: UsagePin, b: UsagePin): boolean {
  if (a.sourceId !== b.sourceId) return false;
  if (isWindowPin(a)) return isWindowPin(b) && a.windowId === b.windowId;
  return !isWindowPin(b) && a.balanceId === b.balanceId;
}

function addDefaultWindowPin(
  seen: Map<string, Map<string, UsagePin>>,
  result: UsagePin[],
  sourceId: string,
  windowId: string,
): void {
  let byWindow = seen.get(sourceId);
  if (!byWindow) {
    byWindow = new Map();
    seen.set(sourceId, byWindow);
  }
  if (!byWindow.has(windowId)) {
    const pin: UsagePin = { sourceId, windowId };
    byWindow.set(windowId, pin);
    result.push(pin);
  }
}

/** The only owner of default and customized pin selection, shared by every usage surface. */
export function effectiveUsagePins(
  preferences: UsagePreferences,
  reports: readonly UsageReportEntry[],
): UsagePin[] {
  if (preferences.pins !== null) return preferences.pins;
  const seen = new Map<string, Map<string, UsagePin>>();
  const result: UsagePin[] = [];
  for (const entry of reports) {
    const snapshot = resolveUsageSnapshot(entry);
    if (!snapshot) continue;
    const { windows } = snapshot.report;
    let firstWithPercent: (typeof windows)[number] | undefined;
    let hasMarked = false;
    for (let i = 0; i < windows.length; i++) {
      const window = windows[i]!;
      if (displayPercent(window, preferences.displayAs) === null) continue;
      if (firstWithPercent === undefined) firstWithPercent = window;
      if (window.summary) {
        hasMarked = true;
        addDefaultWindowPin(seen, result, entry.sourceId, window.id);
      }
    }
    if (!hasMarked && firstWithPercent !== undefined) {
      addDefaultWindowPin(seen, result, entry.sourceId, firstWithPercent.id);
    }
  }
  return result;
}

export function isUsagePinned(
  preferences: UsagePreferences,
  pin: UsagePin,
  reports: readonly UsageReportEntry[],
): boolean {
  return effectiveUsagePins(preferences, reports).some((pinned) => sameUsagePin(pinned, pin));
}

/** The first edit snapshots the displayed defaults before toggling one window. */
export function toggleUsagePin({
  preferences,
  pin,
  reports,
}: {
  preferences: UsagePreferences;
  pin: UsagePin;
  reports: readonly UsageReportEntry[];
}): UsagePreferences {
  const selected = effectiveUsagePins(preferences, reports);
  const pins = selected.some((existing) => sameUsagePin(existing, pin))
    ? selected.filter((existing) => !sameUsagePin(existing, pin))
    : [...selected, pin];
  return { ...preferences, pins };
}

export function setUsageDisplayAs(
  preferences: UsagePreferences,
  displayAs: UsageDisplayAs,
): UsagePreferences {
  return { ...preferences, displayAs };
}

export function setUsageHost(preferences: UsagePreferences, serverId: string): UsagePreferences {
  return { ...preferences, serverId };
}

const compareLocale = new Intl.Collator().compare;

/** Reports the user has not arranged: by provider, then account, then ID. */
function compareByDefaultOrder(a: UsageReportEntry, b: UsageReportEntry): number {
  if (a.sourceLabel !== b.sourceLabel) {
    const bySource = compareLocale(a.sourceLabel, b.sourceLabel);
    if (bySource !== 0) return bySource;
  }
  const accountA = a.account.label ?? "";
  const accountB = b.account.label ?? "";
  if (accountA !== accountB) {
    const byAccount = compareLocale(accountA, accountB);
    if (byAccount !== 0) return byAccount;
  }
  return a.id === b.id ? 0 : compareLocale(a.id, b.id);
}

/**
 * Reports in the order their cards show: the ones the user arranged first, in their order, then
 * the rest in the default order. Arrival order never matters, so a report that streams in late or
 * appears for a new login lands in its own slot.
 */
export function arrangeUsageReports(
  reports: readonly UsageReportEntry[],
  preferences: UsagePreferences,
): UsageReportEntry[] {
  if (reports.length <= 1) return [...reports];
  const { cardOrder } = preferences;
  if (cardOrder.length === 0) {
    return [...reports].sort(compareByDefaultOrder);
  }
  const rank = new Map<string, number>();
  for (let i = 0; i < cardOrder.length; i++) {
    rank.set(cardOrder[i]!, i);
  }
  const arranged: { report: UsageReportEntry; rank: number }[] = [];
  const unarranged: UsageReportEntry[] = [];
  for (let i = 0; i < reports.length; i++) {
    const report = reports[i]!;
    const r = rank.get(report.id);
    if (r !== undefined) {
      arranged.push({ report, rank: r });
    } else {
      unarranged.push(report);
    }
  }
  if (arranged.length === 0) {
    return unarranged.sort(compareByDefaultOrder);
  }
  arranged.sort((a, b) => a.rank - b.rank);
  if (unarranged.length > 1) {
    unarranged.sort(compareByDefaultOrder);
  }
  const result: UsageReportEntry[] = [];
  for (let i = 0; i < arranged.length; i++) {
    result.push(arranged[i]!.report);
  }
  for (let i = 0; i < unarranged.length; i++) {
    result.push(unarranged[i]!);
  }
  return result;
}

/** Reports whose cards are on, in card order: what the sidebar summary reads. */
export function usageReportsOn(
  reports: readonly UsageReportEntry[],
  preferences: UsagePreferences,
): UsageReportEntry[] {
  return arrangeUsageReports(reports, preferences).filter((entry) =>
    isUsageCardOn(preferences, entry),
  );
}

/** A drop as the list reports it: the card the user moved and the shown cards' order after it. */
export interface UsageCardDrop {
  moved: string;
  after: readonly string[];
}

/**
 * The order after the user drops a card. Only the moved card changes place: it goes just before
 * its new successor among the shown cards, or just after its new predecessor when it lands last.
 * Shown cards not yet arranged are added at the end, in their shown order. Other arranged cards
 * keep their places relative to each other. The order is shared by every host, so a drop that
 * arranges a card another host also shows ranks it ahead of that host's unarranged cards.
 */
export function arrangeUsageCards(
  preferences: UsagePreferences,
  { moved, after }: UsageCardDrop,
): UsagePreferences {
  const arranged = new Set([...preferences.cardOrder, moved]);
  const rest = [
    ...preferences.cardOrder.filter((id) => id !== moved),
    ...after.filter((id) => !arranged.has(id)),
  ];
  const index = after.indexOf(moved);
  const successor = after[index + 1];
  const at = successor === undefined ? rest.indexOf(after[index - 1]) + 1 : rest.indexOf(successor);
  rest.splice(at, 0, moved);
  return { ...preferences, cardOrder: rest };
}

/** Whether a report card is shown, honoring an explicit user override before the host's default hint. */
export function isUsageCardOn(
  preferences: UsagePreferences,
  entry: Pick<UsageReportEntry, "id" | "defaultEnabled">,
): boolean {
  const explicit = preferences.cardVisibility[entry.id];
  if (explicit !== undefined) return explicit;
  return entry.defaultEnabled !== false;
}

export function setUsageCardOn(
  preferences: UsagePreferences,
  reportId: string,
  on: boolean,
): UsagePreferences {
  return {
    ...preferences,
    cardVisibility: { ...preferences.cardVisibility, [reportId]: on },
  };
}
