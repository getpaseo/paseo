import { type HeldChat, type HeldRow, readSavedChat } from "./app";
import type { StoredRow } from "./daemon";
import type { ReadableRow } from "./exchanges";
import type { Outcome } from "./simulation";
import { reopen } from "./starts";

export interface WrongOrder {
  /** How many steps it took, to pick the shortest one. */
  length: number;
  /** The steps, what the chat should read, and what it shows and saved instead. */
  story: string;
  /** Rows are only missing: none is shown or saved twice, out of order or with other text. */
  onlyMissesRows: boolean;
}

/**
 * Compares the chat on screen and its saved copy with the daemon's finished history: every row
 * once, complete, in order, with unique IDs. A chat that says older history was not loaded
 * answers only for what follows it.
 */
export async function judge(
  outcome: Outcome,
  finished: readonly StoredRow[],
): Promise<WrongOrder | null> {
  const { held, steps } = outcome;
  const reread = outcome.saved && readSavedChat(await reopen(outcome.saved));
  // A copy saved without its position no longer says where it starts; the chat on screen does.
  const saved = reread && { ...reread, olderBefore: reread.olderBefore ?? held.olderBefore };
  const shownWrong = !reads(held, finished);
  // Every chat with rows to read back has to have saved them.
  const savedWrong = saved ? !reads(saved, finished) : expectedRows(held, finished).length > 0;
  if (!shownWrong && !savedWrong) return null;

  const story = [
    ...steps.map((step, index) => `  ${index + 1}. ${step}`),
    `  Expected: ${describeRows(expectedRows(held, finished))}`,
    `  Shown:    ${describeRows(held.rows)}`,
  ];
  if (savedWrong) story.push(`  Saved:    ${describeSaved(saved)}`);
  return {
    length: steps.length,
    story: story.join("\n"),
    onlyMissesRows:
      holdsOnlyHistory(held.rows, finished) && holdsOnlyHistory(saved?.rows ?? [], finished),
  };
}

export function expectedRows(chat: HeldChat, finished: readonly StoredRow[]): ReadableRow[] {
  const from = chat.olderBefore ?? 0;
  return finished
    .filter((row) => row.seqStart >= from && isShown(row))
    .map(({ kind, text }) => ({ kind, text }));
}

export function describeRows(rows: readonly ReadableRow[]): string {
  if (rows.length === 0) return "(empty)";
  return rows.map(({ kind, text }) => `${kind} ${JSON.stringify(text)}`).join(" | ");
}

function describeSaved(saved: HeldChat | null): string {
  if (!saved) return "nothing";
  const trusted = saved.synced ? "marked complete" : "not marked complete";
  return `${describeRows(saved.rows)} (${trusted})`;
}

function reads(chat: HeldChat, finished: readonly StoredRow[]): boolean {
  const expected = describeRows(expectedRows(chat, finished));
  return hasUniqueIds(chat.rows) && describeRows(chat.rows) === expected;
}

function hasUniqueIds(rows: readonly HeldRow[]): boolean {
  return new Set(rows.map((row) => row.id)).size === rows.length;
}

/** A reply of nothing but whitespace is stored by the daemon and shown by no client. */
function isShown({ kind, text }: ReadableRow): boolean {
  return kind !== "reply" || text.trim() !== "";
}

/** Every held row is all or part of its own row of the history, in the history's order. */
function holdsOnlyHistory(rows: readonly HeldRow[], finished: readonly StoredRow[]): boolean {
  let next = 0;
  const inOrder = rows.every((row) => {
    const found = finished.findIndex((full, index) => index >= next && isPartOf(row, full));
    next = found + 1;
    return found >= 0;
  });
  return inOrder && hasUniqueIds(rows);
}

/** What a row can read while the daemon is still writing it. */
function isPartOf(row: ReadableRow, full: ReadableRow): boolean {
  if (row.kind !== full.kind) return false;
  switch (row.kind) {
    case "reply":
    case "thought":
      // A run of whole chunks: each chunk of an exchange is one word and the space after it.
      return row.text.endsWith(" ") && ` ${full.text}`.includes(` ${row.text}`);
    case "tool":
      return row.text === full.text || row.text === full.text.replace(/completed$/, "running");
    case "prompt":
    case "agent message":
      return row.text === full.text;
  }
}
