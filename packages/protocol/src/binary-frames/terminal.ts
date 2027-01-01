import { z } from "zod";
import type { TerminalCell, TerminalCursor, TerminalState } from "../messages.js";
export {
  TerminalStreamOpcode,
  asUint8Array,
  decodeTerminalStreamFrame,
  encodeTerminalStreamFrame,
  parseTerminalReplayMetadata,
  type TerminalReplayMetadata,
  type TerminalStreamFrame,
} from "./terminal-wire.js";

export const TerminalReplayMetadataSchema = z.object({
  rows: z.number().int().positive(),
  cols: z.number().int().positive(),
  retainedHistoryLines: z.number().int().nonnegative(),
});

export const TerminalStreamResizeSchema = z.object({
  rows: z.number().int().positive(),
  cols: z.number().int().positive(),
  intent: z.enum(["claim", "update"]).optional(),
});

export function encodeTerminalSnapshotPayload(state: TerminalState): Uint8Array {
  return encodeJsonPayload(state);
}

export function decodeTerminalSnapshotPayload(bytes: Uint8Array): TerminalState | null {
  const parsed = decodeJsonPayload(bytes);
  return parseTerminalState(parsed);
}

export function encodeTerminalResizePayload(
  input: z.infer<typeof TerminalStreamResizeSchema>,
): Uint8Array {
  return encodeJsonPayload(input);
}

export function decodeTerminalResizePayload(
  bytes: Uint8Array,
): z.infer<typeof TerminalStreamResizeSchema> | null {
  const parsed = decodeJsonPayload(bytes);
  return parseTerminalResize(parsed);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeJsonPayload(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value));
}

function decodeJsonPayload(bytes: Uint8Array): unknown {
  try {
    const text = textDecoder.decode(bytes);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseTerminalResize(value: unknown): z.infer<typeof TerminalStreamResizeSchema> | null {
  if (!isPlainRecord(value)) return null;
  const rows = value.rows;
  const cols = value.cols;
  if (!isPositiveSafeInt(rows) || !isPositiveSafeInt(cols)) return null;
  const intent = value.intent;
  if (intent === undefined) {
    return { rows, cols };
  }
  if (intent === "claim" || intent === "update") {
    return { rows, cols, intent };
  }
  return null;
}

function parseTerminalCursor(value: unknown): TerminalCursor | null {
  if (!isPlainRecord(value)) return null;
  const row = value.row;
  const col = value.col;
  if (!isFiniteNumber(row) || !isFiniteNumber(col)) return null;

  const cursor: TerminalCursor = { row, col };
  const hidden = value.hidden;
  if (hidden !== undefined) {
    if (typeof hidden !== "boolean") return null;
    cursor.hidden = hidden;
  }
  const style = value.style;
  if (style !== undefined) {
    if (style !== "block" && style !== "underline" && style !== "bar") return null;
    cursor.style = style;
  }
  const blink = value.blink;
  if (blink !== undefined) {
    if (typeof blink !== "boolean") return null;
    cursor.blink = blink;
  }
  return cursor;
}

function parseBooleanArray(value: unknown): boolean[] | null {
  if (!Array.isArray(value)) return null;
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== "boolean") return null;
  }
  return value as boolean[];
}

function stripUnknownCellKeys(value: Record<string, unknown>, char: string): TerminalCell {
  const clean: TerminalCell = { char };
  if (value.fg !== undefined) clean.fg = value.fg as number;
  if (value.bg !== undefined) clean.bg = value.bg as number;
  if (value.fgMode !== undefined) clean.fgMode = value.fgMode as number;
  if (value.bgMode !== undefined) clean.bgMode = value.bgMode as number;
  if (value.bold !== undefined) clean.bold = value.bold as boolean;
  if (value.italic !== undefined) clean.italic = value.italic as boolean;
  if (value.underline !== undefined) clean.underline = value.underline as boolean;
  if (value.dim !== undefined) clean.dim = value.dim as boolean;
  if (value.inverse !== undefined) clean.inverse = value.inverse as boolean;
  if (value.strikethrough !== undefined) clean.strikethrough = value.strikethrough as boolean;
  return clean;
}

function parseTerminalCell(value: unknown): TerminalCell | null {
  if (!isPlainRecord(value)) return null;
  const char = value.char;
  if (typeof char !== "string") return null;

  let hasUnknown = false;
  for (const key in value) {
    switch (key) {
      case "char":
        break;
      case "fg":
      case "bg":
      case "fgMode":
      case "bgMode": {
        const num = value[key];
        if (typeof num !== "number" || !Number.isFinite(num)) return null;
        break;
      }
      case "bold":
      case "italic":
      case "underline":
      case "dim":
      case "inverse":
      case "strikethrough": {
        if (typeof value[key] !== "boolean") return null;
        break;
      }
      default:
        hasUnknown = true;
        break;
    }
  }

  return hasUnknown ? stripUnknownCellKeys(value, char) : (value as TerminalCell);
}

function parseTerminalCellMatrix(value: unknown): TerminalCell[][] | null {
  if (!Array.isArray(value)) return null;
  for (let r = 0; r < value.length; r += 1) {
    const row = value[r];
    if (!Array.isArray(row)) return null;
    for (let c = 0; c < row.length; c += 1) {
      const rawCell = row[c];
      const cell = parseTerminalCell(rawCell);
      if (!cell) return null;
      if (cell !== rawCell) {
        row[c] = cell;
      }
    }
  }
  return value as TerminalCell[][];
}

function parseTerminalState(value: unknown): TerminalState | null {
  if (!isPlainRecord(value)) return null;
  const rows = value.rows;
  const cols = value.cols;
  if (!isFiniteNumber(rows) || !isFiniteNumber(cols)) return null;

  const cursor = parseTerminalCursor(value.cursor);
  if (!cursor) return null;

  const title = value.title;
  if (title !== undefined && typeof title !== "string") return null;

  let gridWrapped: boolean[] | undefined;
  if (value.gridWrapped !== undefined) {
    const parsedGridWrapped = parseBooleanArray(value.gridWrapped);
    if (!parsedGridWrapped) return null;
    gridWrapped = parsedGridWrapped;
  }

  let scrollbackWrapped: boolean[] | undefined;
  if (value.scrollbackWrapped !== undefined) {
    const parsedScrollbackWrapped = parseBooleanArray(value.scrollbackWrapped);
    if (!parsedScrollbackWrapped) return null;
    scrollbackWrapped = parsedScrollbackWrapped;
  }

  const grid = parseTerminalCellMatrix(value.grid);
  if (!grid) return null;

  const scrollback = parseTerminalCellMatrix(value.scrollback);
  if (!scrollback) return null;

  const state: TerminalState = {
    rows,
    cols,
    grid,
    scrollback,
    cursor,
  };
  if (title !== undefined) state.title = title;
  if (gridWrapped !== undefined) state.gridWrapped = gridWrapped;
  if (scrollbackWrapped !== undefined) state.scrollbackWrapped = scrollbackWrapped;
  return state;
}
