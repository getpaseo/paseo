// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CORPUS_COMMANDS } from "./fixtures/prompt-corpus";
import { createPromptLanguage } from "./grammar";

// The unit project resolves web files first. This is the view iOS and Android get.
const { PromptText } = await vi.importActual<typeof import("./prompt-text")>("./prompt-text.tsx");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("shows the prompt as written, as selectable message text", () => {
  const source = '/compact @"docs/release notes.md" /review';
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);

  act(() => {
    root.render(
      <PromptText
        testID="prompt-text"
        source={source}
        prompt={createPromptLanguage(CORPUS_COMMANDS)}
      />,
    );
  });

  const body = container.querySelector<HTMLElement>('[data-testid="prompt-text"]')!;
  expect(body.childNodes).toHaveLength(1);
  expect(body.textContent).toBe(source);
  expect(body.dataset.messageText).toBe("true");
  expect(getComputedStyle(body).userSelect).toBe("text");
  act(() => root.unmount());
  container.remove();
});
