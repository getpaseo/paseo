// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lightTheme } from "@/styles/theme";
import type { PromptTextProps } from "../prompt/types";
import { CORPUS_COMMANDS, PROMPT_CORPUS, type PromptCorpusCase } from "./fixtures/prompt-corpus";
import { createPromptLanguage, type PromptToken } from "./grammar";

// The unit project resolves web files first. These are the views iOS, Android and GPUI get.
const { PromptText, SourceRunPromptText } =
  await vi.importActual<typeof import("./prompt-text")>("./prompt-text.tsx");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let unmount = () => {};
afterEach(() => unmount());

function mount(View: (props: PromptTextProps) => ReactElement, example: PromptCorpusCase) {
  const prompt = createPromptLanguage(example.commands ?? CORPUS_COMMANDS);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  act(() => {
    root.render(<View testID="prompt-text" source={example.source} prompt={prompt} />);
  });
  unmount = () => {
    act(() => root.unmount());
    container.remove();
  };
  return container.querySelector<HTMLElement>('[data-testid="prompt-text"]')!;
}

function expectSelectableMessageText(body: HTMLElement, source: string) {
  expect(body.textContent).toBe(source);
  expect(body.dataset.messageText).toBe("true");
  expect(getComputedStyle(body).userSelect).toBe("text");
}

/** `color` as the DOM reports a computed color. */
function computed(color: string): string {
  const probe = document.body.appendChild(document.createElement("span"));
  probe.style.color = color;
  const result = getComputedStyle(probe).color;
  probe.remove();
  return result;
}

/** The runs drawn apart from the surrounding text, each with where it sits in the prompt. */
function styledRuns(body: HTMLElement) {
  let start = 0;
  const runs = [];
  for (const node of body.childNodes) {
    const text = node.textContent ?? "";
    if (node instanceof HTMLElement) {
      const style = getComputedStyle(node);
      runs.push({ start, source: text, color: style.color, fill: style.backgroundColor });
    }
    start += text.length;
  }
  return runs;
}

function expectedRuns(source: string, tokens: readonly PromptToken[]) {
  return tokens.map((token) => ({
    start: token.start,
    source: source.slice(token.start, token.end),
    color: computed(token.kind === "file" ? "#111111" : lightTheme.colors.accentBright),
    fill: computed("#f4f4f5"),
  }));
}

describe("native PromptText", () => {
  it.each(PROMPT_CORPUS)("shows the prompt as written: $name", (example) => {
    const body = mount(PromptText, example);

    expectSelectableMessageText(body, example.source);
    expect(body.childElementCount).toBe(0);
  });
});

describe("native PromptText with source runs on", () => {
  it.each(PROMPT_CORPUS)("styles each token's own text: $name", (example) => {
    const body = mount(SourceRunPromptText, example);

    expectSelectableMessageText(body, example.source);
    expect(styledRuns(body)).toEqual(expectedRuns(example.source, example.sent ?? example.editing));
  });
});
