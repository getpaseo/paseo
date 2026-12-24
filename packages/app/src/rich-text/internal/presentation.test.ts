import { describe, expect, it } from "vitest";
import { CORPUS_COMMANDS, PROMPT_CORPUS } from "./fixtures/prompt-corpus";
import { createPromptLanguage, type PromptToken } from "./grammar";
import { renderSent, type Paint } from "./presentation";

/** One thing a surface was asked to paint. */
type Run =
  | { type: "text"; start: number; source: string }
  | { type: "pill"; start: number; source: string; token: PromptToken };

const record: Paint<Run> = {
  text: (source, start) => ({ type: "text", start, source }),
  pill: ({ kind, label, title, source }, start) => ({
    type: "pill",
    start,
    source,
    token: { kind, label, title, start, end: start + source.length },
  }),
};

describe("renderSent", () => {
  it.each(PROMPT_CORPUS)("paints every character once, in order: $name", (example) => {
    const language = createPromptLanguage(example.commands ?? CORPUS_COMMANDS);

    const runs = renderSent(language, example.source, record);

    expect(runs.map((run) => run.source).join("")).toBe(example.source);
    let offset = 0;
    for (const run of runs) {
      expect(run.start).toBe(offset);
      expect(run.source).not.toBe("");
      offset += run.source.length;
    }
    const pills = runs.flatMap((run) => (run.type === "pill" ? [run.token] : []));
    expect(pills).toEqual(example.sent ?? example.editing);
  });
});
