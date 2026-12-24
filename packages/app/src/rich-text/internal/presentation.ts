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

/** What a kind looks like and does. Colors are theme color names. */
export type Role = Readonly<{
  ink: "foreground" | "accentBright";
  icon: "materialFile" | null;
  fill: "surface2";
  action: "none";
  /** What copying the pill gives: the exact text it stands for. */
  copy: "source";
}>;

const roles = {
  file: {
    ink: "foreground",
    icon: "materialFile",
    fill: "surface2",
    action: "none",
    copy: "source",
  },
  command: { ink: "accentBright", icon: null, fill: "surface2", action: "none", copy: "source" },
  skill: { ink: "accentBright", icon: null, fill: "surface2", action: "none", copy: "source" },
} as const satisfies Record<PromptTokenKind, Role>;

export type Pill = Atom & Role & Readonly<{ source: string }>;

/** How a surface draws a prompt: runs of plain text and pills, each at its UTF-16 offset. */
export interface Paint<T> {
  text(source: string, start: number): T;
  pill(value: Pill, start: number, selected: boolean): T;
}

export function isPromptTokenKind(value: unknown): value is PromptTokenKind {
  return typeof value === "string" && Object.hasOwn(roles, value);
}

/** The pill for `atom`, which stands for `source` in the prompt. */
export function present(atom: Atom, source: string): Pill {
  const { kind, label, title } = atom;
  return { kind, label, title, source, ...roles[kind] };
}
