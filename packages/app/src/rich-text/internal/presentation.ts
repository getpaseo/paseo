import { readPromptTokens, type PromptLanguage } from "./grammar";

// How each kind of token is presented. A surface that draws a prompt takes its look from here, so
// no surface decides for itself what a kind looks like.

export type PromptTokenKind = "file" | "command" | "skill";

/** A token as a surface shows it, wherever it sits in the prompt. */
export type Atom = Readonly<{
  kind: PromptTokenKind;
  /** Text shown in the pill. */
  label: string;
  /** Full value for the tooltip and accessible name, such as the relative path. */
  title: string;
}>;

/** What a kind looks like. Colors are theme color names. */
export type Role = Readonly<{
  ink: "foreground" | "promptAccent";
  icon: "materialFile" | null;
  fill: "interactionHighlight" | "promptAccentFill";
}>;

const roles = {
  file: { ink: "foreground", icon: "materialFile", fill: "interactionHighlight" },
  command: { ink: "promptAccent", icon: null, fill: "promptAccentFill" },
  skill: { ink: "promptAccent", icon: null, fill: "promptAccentFill" },
} as const satisfies Record<PromptTokenKind, Role>;

/** A token as drawn: its look, and `source`, the exact text it stands for. */
export type Pill = Atom & Role & Readonly<{ source: string }>;

/** How a surface draws a prompt: runs of plain text and pills, each at its UTF-16 offset. */
export interface Paint<T> {
  text(source: string, start: number): T;
  pill(value: Pill, start: number): T;
}

export function isPromptTokenKind(value: unknown): value is PromptTokenKind {
  return typeof value === "string" && Object.hasOwn(roles, value);
}

/** The pill for `atom`, which stands for `source` in the prompt. */
export function present(atom: Atom, source: string): Pill {
  const { kind, label, title } = atom;
  return { kind, label, title, source, ...roles[kind] };
}

/**
 * A sent prompt as `paint` draws it: every run of plain text and every pill, in order. Together
 * their sources are exactly `source`.
 */
export function renderSent<T>(
  language: PromptLanguage,
  source: string,
  paint: Paint<T>,
): readonly T[] {
  const painted: T[] = [];
  let end = 0;
  for (const token of readPromptTokens(language, source, "sent")) {
    if (token.start > end) painted.push(paint.text(source.slice(end, token.start), end));
    const pill = present(token, source.slice(token.start, token.end));
    painted.push(paint.pill(pill, token.start));
    end = token.end;
  }
  if (end < source.length) painted.push(paint.text(source.slice(end), end));
  return painted;
}
