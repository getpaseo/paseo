import { MAX_EXPLICIT_AGENT_TITLE_CHARS } from "@getpaseo/protocol/agent-title-limits";
import type { NameHistoryEntry, TitleSource } from "@getpaseo/protocol/messages";

/** The most recent names a record keeps. */
export const NAME_HISTORY_LIMIT = 20;

export const TITLE_LOCKED_ERROR_CODE = "title_locked";

/** The title fields agent and workspace records share. */
export interface TitledRecord {
  title?: string | null;
  titleSource?: TitleSource;
  nameHistory?: NameHistoryEntry[];
  updatedAt: string;
}

export interface TitleWrite {
  source: TitleSource;
  /** Lets a non-user writer replace a title the user set. */
  allowOverwriteUserTitle?: boolean;
}

export interface TitleFields {
  title: string | null;
  /** Who made the latest title write, including one that cleared it. */
  titleSource: TitleSource | undefined;
  nameHistory: NameHistoryEntry[] | undefined;
}

export class TitleLockedError extends Error {
  readonly code = TITLE_LOCKED_ERROR_CODE;

  constructor(currentTitle: string) {
    super(
      `Title "${currentTitle}" was set by the user and is locked. ` +
        "Pass allowOverwriteUserTitle (CLI: --force-user-title) to replace it.",
    );
    this.name = "TitleLockedError";
  }
}

export function isTitleLocked(record: TitledRecord, write: TitleWrite): boolean {
  return (
    record.titleSource === "user" &&
    Boolean(record.title) &&
    write.source !== "user" &&
    write.allowOverwriteUserTitle !== true
  );
}

/**
 * The title fields a record has after `title` is written to it. Throws TitleLockedError, leaving
 * the caller nothing to persist, when the write may not replace a user-set title.
 */
export function resolveTitleChange(
  record: TitledRecord,
  title: string | null,
  write: TitleWrite,
  at: string = new Date().toISOString(),
): TitleFields {
  if (record.title && isTitleLocked(record, write)) {
    throw new TitleLockedError(record.title);
  }
  let history = record.nameHistory ?? [];
  // A title written before history existed is kept as the first entry.
  if (history.length === 0 && record.title) {
    history = appendName([], {
      name: record.title,
      at: record.updatedAt,
      source: record.titleSource ?? "automation",
    });
  }
  if (title) {
    history = appendName(history, { name: title, at, source: write.source });
  }
  return {
    title,
    titleSource: write.source,
    nameHistory: history.length > 0 ? history : undefined,
  };
}

/** The title fields of a record being created. */
export function initialTitleFields(
  title: string | null | undefined,
  at: string,
): { title: string | null; titleSource?: TitleSource; nameHistory?: NameHistoryEntry[] } {
  const name = title?.trim();
  if (!name) {
    return { title: null };
  }
  return {
    title: name,
    titleSource: "automation",
    nameHistory: appendName([], { name, at, source: "automation" }),
  };
}

/** Returns `record` with the title fields applied, dropping the ones that are now unset. */
export function withTitleFields<TRecord extends TitledRecord>(
  record: TRecord,
  fields: TitleFields,
): TRecord {
  const { titleSource: _source, nameHistory: _history, ...rest } = record;
  return {
    ...rest,
    title: fields.title,
    ...(fields.titleSource ? { titleSource: fields.titleSource } : {}),
    ...(fields.nameHistory ? { nameHistory: fields.nameHistory } : {}),
  } as TRecord;
}

/** The provenance fields of a record, for wire payloads. Unset fields are omitted. */
export function titleProvenance(
  record: Pick<TitledRecord, "titleSource" | "nameHistory"> | null | undefined,
): { titleSource?: TitleSource; nameHistory?: NameHistoryEntry[] } {
  return {
    ...(record?.titleSource ? { titleSource: record.titleSource } : {}),
    ...(record?.nameHistory ? { nameHistory: record.nameHistory } : {}),
  };
}

function appendName(history: NameHistoryEntry[], added: NameHistoryEntry): NameHistoryEntry[] {
  // Renames have no length limit and every snapshot carries the history, so entries are cut.
  const entry = { ...added, name: added.name.slice(0, MAX_EXPLICIT_AGENT_TITLE_CHARS) };
  const latest = history.at(-1);
  if (latest && latest.name === entry.name && latest.source === entry.source) {
    return history;
  }
  return [...history, entry].slice(-NAME_HISTORY_LIMIT);
}

/** A committed title write on an existing record. */
export interface TitleChange {
  previousTitle: string | null;
  title: string | null;
  source: TitleSource;
}

/** What changed about the title between two versions of a record, or null when nothing did. */
export function describeTitleChange(
  previous: Omit<TitledRecord, "updatedAt">,
  next: Omit<TitledRecord, "updatedAt">,
): TitleChange | null {
  const previousTitle = previous.title ?? null;
  const title = next.title ?? null;
  if (previousTitle === title && previous.titleSource === next.titleSource) {
    return null;
  }
  return { previousTitle, title, source: next.titleSource ?? "automation" };
}
