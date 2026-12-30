// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PromptTextProps } from "../prompt/types";
import { expectedTokenColors } from "./fixtures/prompt-colors";
import { CORPUS_COMMANDS, PROMPT_CORPUS, type PromptCorpusCase } from "./fixtures/prompt-corpus";
import { createPromptLanguage, type PromptToken } from "./grammar";

// The unit project resolves web files first. These are the views iOS, Android and GPUI get.
const { PromptText, PromptTextView } =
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

/** Whether `element` sets its text apart from the plain text around the message. */
function isDrawnApart(element: Element, plainColor: string): boolean {
  const { color, backgroundColor } = getComputedStyle(element);
  const hasFill = !["", "transparent", "rgba(0, 0, 0, 0)"].includes(backgroundColor);
  // jsdom leaves an inherited color empty.
  return hasFill || !["", plainColor].includes(color);
}

/** The runs drawn apart from the plain text, each with where it sits in the prompt. */
function styledRuns(body: HTMLElement) {
  const plainColor = getComputedStyle(body).color;
  const runs = new Map<Element, { start: number; source: string; color: string; fill: string }>();
  const texts = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let start = 0;
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const text = node.textContent ?? "";
    let element = node.parentElement!;
    while (element !== body && !isDrawnApart(element, plainColor)) element = element.parentElement!;
    if (isDrawnApart(element, plainColor)) {
      const { color, backgroundColor: fill } = getComputedStyle(element);
      const run = runs.get(element) ?? { start, source: "", color, fill };
      runs.set(element, { ...run, source: run.source + text });
    }
    start += text.length;
  }
  return [...runs.values()];
}

function expectedRuns(source: string, tokens: readonly PromptToken[]) {
  return tokens.map((token) => ({
    start: token.start,
    source: source.slice(token.start, token.end),
    ...expectedTokenColors(token.kind),
  }));
}

describe("native PromptText", () => {
  it.each(PROMPT_CORPUS)("shows the prompt as written: $name", (example) => {
    const body = mount(PromptText, example);

    expectSelectableMessageText(body, example.source);
    expect(styledRuns(body)).toEqual([]);
  });
});

describe("native PromptText with source runs on", () => {
  it.each(PROMPT_CORPUS)("styles each token's own text: $name", (example) => {
    const body = mount((props) => <PromptTextView {...props} showsSourceRuns />, example);

    expectSelectableMessageText(body, example.source);
    expect(styledRuns(body)).toEqual(expectedRuns(example.source, example.sent ?? example.editing));
  });
});
