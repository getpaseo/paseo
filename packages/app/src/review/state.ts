import { z } from "zod";

export type ReviewDraftMode = "uncommitted" | "base" | "all";
export type ReviewDraftSide = "old" | "new";

export interface ReviewDraftComment {
  id: string;
  filePath: string;
  side: ReviewDraftSide;
  lineNumber: number;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewDraftStoreState {
  drafts: Record<string, ReviewDraftComment[]>;
}

export interface SerializedReviewDraftState {
  drafts: Record<string, ReviewDraftComment[]>;
  activeModesByScope?: Record<string, ReviewDraftMode>;
}

const IsoDateTimeSchema = z.string().datetime({ offset: true });
export const ReviewDraftCommentSchema: z.ZodType<ReviewDraftComment> = z.strictObject({
  id: z.string(),
  filePath: z.string(),
  side: z.enum(["old", "new"]),
  lineNumber: z.number().int().positive(),
  body: z.string(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});

export const SerializedReviewDraftStateSchema: z.ZodType<SerializedReviewDraftState> =
  z.strictObject({
    drafts: z.record(z.string(), z.array(ReviewDraftCommentSchema)),
    // COMPAT(reviewDraftModes): v1 persisted this field; v2 discards it during migration.
    activeModesByScope: z.record(z.string(), z.enum(["uncommitted", "base"])).optional(),
  });

export function addCommentToState(
  state: ReviewDraftStoreState,
  input: { key: string; comment: ReviewDraftComment },
): ReviewDraftStoreState {
  return {
    ...state,
    drafts: {
      ...state.drafts,
      [input.key]: [...(state.drafts[input.key] ?? []), input.comment],
    },
  };
}

export function updateCommentInState(
  state: ReviewDraftStoreState,
  input: {
    key: string;
    id: string;
    updates: Partial<Pick<ReviewDraftComment, "body">>;
    updatedAt: string;
  },
): ReviewDraftStoreState {
  const comments = state.drafts[input.key] ?? [];
  if (!comments.some((comment) => comment.id === input.id)) {
    return state;
  }
  return {
    ...state,
    drafts: {
      ...state.drafts,
      [input.key]: comments.map((comment) =>
        applyCommentUpdates(comment, input.id, input.updates, input.updatedAt),
      ),
    },
  };
}

export function deleteCommentFromState(
  state: ReviewDraftStoreState,
  input: { key: string; id: string },
): ReviewDraftStoreState {
  const comments = state.drafts[input.key] ?? [];
  if (!comments.some((comment) => comment.id === input.id)) {
    return state;
  }
  return {
    ...state,
    drafts: {
      ...state.drafts,
      [input.key]: comments.filter((comment) => comment.id !== input.id),
    },
  };
}

export function clearReviewInState(
  state: ReviewDraftStoreState,
  input: { key: string },
): ReviewDraftStoreState {
  if (!state.drafts[input.key]) {
    return state;
  }
  const nextDrafts = { ...state.drafts };
  delete nextDrafts[input.key];
  return { ...state, drafts: nextDrafts };
}

export function serializeReviewDraftState(
  state: ReviewDraftStoreState,
): SerializedReviewDraftState {
  return {
    drafts: state.drafts,
  };
}

function isAllowedReviewCommentKey(key: string): boolean {
  return (
    key === "id" ||
    key === "filePath" ||
    key === "side" ||
    key === "lineNumber" ||
    key === "body" ||
    key === "createdAt" ||
    key === "updatedAt" ||
    key === "__proto__"
  );
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTwoDigits(value: string, offset: number): number {
  const hi = value.charCodeAt(offset) - 48;
  const lo = value.charCodeAt(offset + 1) - 48;
  if (hi < 0 || hi > 9 || lo < 0 || lo > 9) return -1;
  return hi * 10 + lo;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function isValidIsoDatePrefix(value: string): boolean {
  if (value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45) return false;
  const yearHi = parseTwoDigits(value, 0);
  const yearLo = parseTwoDigits(value, 2);
  if (yearHi < 0 || yearLo < 0) return false;
  const month = parseTwoDigits(value, 5);
  if (month < 1 || month > 12) return false;
  const day = parseTwoDigits(value, 8);
  return day >= 1 && day <= daysInMonth(yearHi * 100 + yearLo, month);
}

function skipOptionalSeconds(value: string, startIndex: number): number {
  const len = value.length;
  if (value.charCodeAt(startIndex) !== 58) return startIndex;
  if (startIndex + 3 >= len) return -1;
  const second = parseTwoDigits(value, startIndex + 1);
  if (second < 0 || second > 59) return -1;
  let index = startIndex + 3;
  if (value.charCodeAt(index) !== 46) return index;
  index += 1;
  const fracStart = index;
  while (index < len) {
    const digit = value.charCodeAt(index) - 48;
    if (digit < 0 || digit > 9) break;
    index += 1;
  }
  return index > fracStart && index < len ? index : -1;
}

function isValidTimezoneOffset(value: string, index: number): boolean {
  const len = value.length;
  const tzCode = value.charCodeAt(index);
  if (tzCode === 90) return index + 1 === len;
  if (tzCode !== 43 && tzCode !== 45) return false;
  if (index + 6 !== len || value.charCodeAt(index + 3) !== 58) return false;
  const tzHour = parseTwoDigits(value, index + 1);
  const tzMinute = parseTwoDigits(value, index + 4);
  return tzHour >= 0 && tzHour <= 23 && tzMinute >= 0 && tzMinute <= 59;
}

/**
 * Exact zero-regex validator matching Zod v4 `z.string().datetime({ offset: true })`:
 * `YYYY-MM-DDTHH:MM(:SS(.digits)?)?(Z|[+-]HH:MM)` with Gregorian leap-year validation.
 */
function isIsoDateTimeWithOffset(value: string): boolean {
  if (value.length < 17 || value.charCodeAt(10) !== 84 || value.charCodeAt(13) !== 58) {
    return false;
  }
  if (!isValidIsoDatePrefix(value)) return false;
  const hour = parseTwoDigits(value, 11);
  const minute = parseTwoDigits(value, 14);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return false;
  const tzIndex = skipOptionalSeconds(value, 16);
  return tzIndex >= 0 && isValidTimezoneOffset(value, tzIndex);
}

function parseReviewDraftComment(value: unknown): ReviewDraftComment | null {
  if (!isPlainObjectRecord(value)) return null;
  for (const key in value) {
    if (!isAllowedReviewCommentKey(key)) return null;
  }

  const id = value.id;
  const filePath = value.filePath;
  const side = value.side;
  const lineNumber = value.lineNumber;
  const body = value.body;
  const createdAt = value.createdAt;
  const updatedAt = value.updatedAt;
  if (
    typeof id !== "string" ||
    typeof filePath !== "string" ||
    (side !== "old" && side !== "new") ||
    typeof lineNumber !== "number" ||
    !Number.isSafeInteger(lineNumber) ||
    lineNumber <= 0 ||
    typeof body !== "string" ||
    typeof createdAt !== "string" ||
    typeof updatedAt !== "string" ||
    !isIsoDateTimeWithOffset(createdAt) ||
    !isIsoDateTimeWithOffset(updatedAt)
  ) {
    return null;
  }

  return { id, filePath, side, lineNumber, body, createdAt, updatedAt };
}

export function normalizePersistedState(state: unknown): ReviewDraftStoreState {
  if (!isPlainObjectRecord(state)) {
    return { drafts: {} };
  }
  for (const key in state) {
    if (key !== "drafts" && key !== "activeModesByScope" && key !== "__proto__") {
      return { drafts: {} };
    }
  }

  const rawActiveModes = state.activeModesByScope;
  if (rawActiveModes !== undefined) {
    if (!isPlainObjectRecord(rawActiveModes)) {
      return { drafts: {} };
    }
    for (const scope in rawActiveModes) {
      if (!Object.hasOwn(rawActiveModes, scope) || scope === "__proto__") continue;
      const mode = rawActiveModes[scope];
      if (mode !== "uncommitted" && mode !== "base") {
        return { drafts: {} };
      }
    }
  }

  const rawDrafts = state.drafts;
  if (!isPlainObjectRecord(rawDrafts)) {
    return { drafts: {} };
  }

  const drafts: Record<string, ReviewDraftComment[]> = {};
  for (const key in rawDrafts) {
    if (!Object.hasOwn(rawDrafts, key) || key === "__proto__") continue;
    const rawComments = rawDrafts[key];
    if (!Array.isArray(rawComments)) {
      return { drafts: {} };
    }
    const comments: ReviewDraftComment[] = [];
    for (let index = 0; index < rawComments.length; index++) {
      const parsed = parseReviewDraftComment(rawComments[index]);
      if (parsed === null) {
        return { drafts: {} };
      }
      comments.push(parsed);
    }
    drafts[key] = comments;
  }

  return { drafts };
}

function applyCommentUpdates(
  comment: ReviewDraftComment,
  targetId: string,
  updates: Partial<Pick<ReviewDraftComment, "body">>,
  updatedAt: string,
): ReviewDraftComment {
  if (comment.id !== targetId) {
    return comment;
  }
  return {
    id: comment.id,
    filePath: comment.filePath,
    side: comment.side,
    lineNumber: comment.lineNumber,
    body: updates.body ?? comment.body,
    createdAt: comment.createdAt,
    updatedAt,
  };
}
