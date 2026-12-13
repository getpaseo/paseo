import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { within } from "@testing-library/dom";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n as testI18n } from "@/i18n/i18next";
import { dispatchTopOverlayKeyDown } from "@/keyboard";
import type { PendingPermission } from "@/types/shared";
import { QuestionFormCard } from "./question-form-card";

// Load translations so controls expose their real accessible names.
void testI18n;

// The Markdown engine does not load in this harness; question and option text are covered by
// e2e/browser/question-prompt-pagination.spec.ts. Plain text keeps these tests on the answers.
vi.mock("@/components/markdown/renderer", () => ({
  MarkdownRenderer: ({ text }: { text: string }) => <span>{text}</span>,
}));

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

/**
 * A real browser with the real web `EditingTextInput`, because the bug under test lives in the
 * gap between that input and React state: the input owns its text and never replays state, so a
 * card that drops the Other text from state alone keeps showing it while submit ignores it.
 */

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

function buildPermission(
  question: Record<string, unknown>,
  following: Record<string, unknown>[] = [],
): PendingPermission {
  return {
    key: "perm-1",
    agentId: "agent-1",
    request: {
      id: "perm-1",
      provider: "claude",
      name: "AskUserQuestion",
      kind: "question",
      input: { questions: [question, ...following] },
    },
  };
}

function mountCard(
  question: Record<string, unknown>,
  following: Record<string, unknown>[] = [],
  takesKeys = false,
) {
  const onRespond = vi.fn<(response: AgentPermissionResponse) => void>();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <QuestionFormCard
          permission={buildPermission(question, following)}
          takesKeys={takesKeys}
          onRespond={onRespond}
          isResponding={false}
          responseError={null}
        />
      </CoreRegistriesProvider>,
    ),
  );
  mounted.push({ root, container });

  const view = within(container);
  const otherInput = () =>
    view.getByRole<HTMLInputElement>("textbox", { name: String(question.question) });
  const check = (label: string) =>
    act(() =>
      (
        view.queryByRole("radio", { name: label }) ?? view.getByRole("checkbox", { name: label })
      ).click(),
    );
  const type = (text: string) => {
    const input = otherInput();
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!valueSetter) throw new Error("HTML input value setter is unavailable");
    act(() => {
      valueSetter.call(input, text);
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
    });
  };
  const submit = () => act(() => view.getByRole("button", { name: "Submit" }).click());
  const submittedAnswers = (): Record<string, string> => {
    const response = onRespond.mock.calls[0]?.[0];
    if (!response || response.behavior !== "allow") throw new Error("card did not submit");
    return (response.updatedInput as { answers: Record<string, string> }).answers;
  };
  /** Offers a key press to the form the way the app's key sources do; true when the form took it. */
  const press = (key: string, init: KeyboardEventInit = {}) => {
    let taken = false;
    act(() => {
      taken = dispatchTopOverlayKeyDown(new KeyboardEvent("keydown", { key, ...init }));
    });
    return taken;
  };
  const isChecked = (label: string) =>
    (
      view.queryByRole("radio", { name: label }) ?? view.getByRole("checkbox", { name: label })
    ).getAttribute("aria-checked") === "true";
  return { check, type, otherInput, submit, submittedAnswers, view, onRespond, press, isChecked };
}

const multiSelectQuestion = {
  question: "Which fruits do you like?",
  header: "Fruits",
  options: [{ label: "Apple" }, { label: "Banana" }, { label: "Cherry" }],
  multiSelect: true,
  allowOther: true,
};

const singleSelectQuestion = {
  question: "Which provider?",
  header: "Provider",
  options: [{ label: "Claude Code" }, { label: "Codex" }],
  multiSelect: false,
  allowOther: true,
};

describe("QuestionFormCard other answers", () => {
  it("keeps checked options when the other answer is typed afterwards (multi-select)", () => {
    const card = mountCard(multiSelectQuestion);

    card.check("Apple");
    card.check("Cherry");
    card.type("durian");
    card.submit();

    expect(card.submittedAnswers()).toEqual({
      Fruits: "Apple, Cherry, durian",
      "Which fruits do you like?": "Apple, Cherry, durian",
    });
  });

  it("keeps the typed other answer when options are checked afterwards (multi-select)", () => {
    const card = mountCard(multiSelectQuestion);

    card.type("durian");
    card.check("Apple");
    card.check("Banana");

    expect(card.otherInput().value).toBe("durian");
    card.submit();
    expect(card.submittedAnswers()).toEqual({
      Fruits: "Apple, Banana, durian",
      "Which fruits do you like?": "Apple, Banana, durian",
    });
  });

  it("replaces the selected option with the typed other answer (single-select)", () => {
    const card = mountCard(singleSelectQuestion);

    card.check("Codex");
    card.type("OpenCode");
    card.submit();

    expect(card.submittedAnswers()).toEqual({
      Provider: "OpenCode",
      "Which provider?": "OpenCode",
    });
  });

  it("clears the typed other answer on screen when an option is picked afterwards (single-select)", () => {
    const card = mountCard(singleSelectQuestion);

    card.type("OpenCode");
    card.check("Codex");

    expect(card.otherInput().value).toBe("");
    card.submit();
    expect(card.submittedAnswers()).toEqual({
      Provider: "Codex",
      "Which provider?": "Codex",
    });
  });
});

describe("QuestionFormCard explicit navigation", () => {
  it("keeps a picked option visible until Next and submits only on Submit", () => {
    const card = mountCard(singleSelectQuestion, [multiSelectQuestion]);
    card.check("Codex");
    expect(card.view.getByRole("radio", { name: "Codex" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(card.onRespond).not.toHaveBeenCalled();
    act(() => card.view.getByRole("button", { name: "Next" }).click());
    card.check("Apple");
    expect(card.onRespond).not.toHaveBeenCalled();
    card.submit();
    expect(card.submittedAnswers()).toEqual({
      Provider: "Codex",
      "Which provider?": "Codex",
      Fruits: "Apple",
      "Which fruits do you like?": "Apple",
    });
  });

  it("keeps both answers when two questions share a header", () => {
    const card = mountCard(
      {
        question: "Did the check pass?",
        header: "Check",
        options: [{ label: "Passed" }, { label: "Something failed" }],
        multiSelect: false,
      },
      [
        {
          question: "Roll it out?",
          header: "Check",
          options: [{ label: "Yes" }, { label: "Not yet" }],
          multiSelect: false,
        },
      ],
    );
    card.check("Passed");
    act(() => card.view.getByRole("button", { name: "Next" }).click());
    card.check("Not yet");
    card.submit();
    expect(card.submittedAnswers()).toMatchObject({
      "Did the check pass?": "Passed",
      "Roll it out?": "Not yet",
    });
  });

  it("selects an option when its description is clicked without submitting", () => {
    const card = mountCard({
      ...singleSelectQuestion,
      options: [{ label: "Codex", description: "Use this provider" }],
    });
    act(() => card.view.getByText("Use this provider").click());
    expect(card.view.getByRole("radio", { name: "Codex" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(card.onRespond).not.toHaveBeenCalled();
  });
});

describe("QuestionFormCard keys", () => {
  function mountComposer(draft: string) {
    const composer = document.createElement("div");
    composer.dataset.testid = "message-input-root";
    const editor = document.createElement("textarea");
    editor.value = draft;
    composer.append(editor);
    document.body.append(composer);
    editor.focus();
    return { editor, remove: () => composer.remove() };
  }

  it("picks an option with its digit and submits with Enter", () => {
    const card = mountCard(singleSelectQuestion, [], true);

    expect(card.press("2", { code: "Digit2" })).toBe(true);
    expect(card.isChecked("Codex")).toBe(true);
    expect(card.press("Enter")).toBe(true);

    expect(card.submittedAnswers()).toEqual({ Provider: "Codex", "Which provider?": "Codex" });
  });

  it("moves the selection with the arrows on a single-select question", () => {
    const card = mountCard(singleSelectQuestion, [], true);

    card.press("ArrowUp");
    expect(card.isChecked("Codex")).toBe(true);
    card.press("ArrowUp");
    expect(card.isChecked("Claude Code")).toBe(true);
    expect(card.isChecked("Codex")).toBe(false);
  });

  it("moves a cursor and toggles with Space on a multi-select question", () => {
    const card = mountCard(multiSelectQuestion, [], true);

    card.press("ArrowDown");
    card.press("ArrowDown");
    expect(card.isChecked("Banana")).toBe(false);
    card.press(" ");
    card.press("3", { code: "Digit3" });
    card.press("3", { code: "Digit3" });
    card.press("1", { code: "Digit1" });
    card.press("Enter", { metaKey: true });

    expect(card.submittedAnswers()).toEqual({
      Fruits: "Banana, Apple",
      "Which fruits do you like?": "Banana, Apple",
    });
  });

  it("steps through the questions with Enter before it submits", () => {
    const card = mountCard(singleSelectQuestion, [multiSelectQuestion], true);

    card.press("1", { code: "Digit1" });
    card.press("Enter");
    expect(card.onRespond).not.toHaveBeenCalled();
    card.press("2", { code: "Digit2" });
    card.press("Enter");

    expect(card.submittedAnswers()).toEqual({
      Provider: "Claude Code",
      "Which provider?": "Claude Code",
      Fruits: "Banana",
      "Which fruits do you like?": "Banana",
    });
  });

  it("dismisses with Escape", () => {
    const card = mountCard(singleSelectQuestion, [], true);

    card.press("Escape");

    expect(card.onRespond).toHaveBeenCalledWith({ behavior: "deny", message: "Dismissed by user" });
  });

  it("types into the other answer from an empty composer, and Enter submits it", async () => {
    const card = mountCard(singleSelectQuestion, [], true);
    const composer = mountComposer("");
    try {
      await userEvent.keyboard("OpenCode 2");

      expect(composer.editor.value).toBe("");
      expect(card.otherInput().value).toBe("OpenCode 2");
      await userEvent.keyboard("{Enter}");
      expect(card.submittedAnswers()).toEqual({
        Provider: "OpenCode 2",
        "Which provider?": "OpenCode 2",
      });
    } finally {
      composer.remove();
    }
  });

  it("leaves every key to a composer that holds a draft", () => {
    const card = mountCard(singleSelectQuestion, [], true);
    const composer = mountComposer("Fix items");
    try {
      expect(card.press("1", { code: "Digit1" })).toBe(false);
      expect(card.press("Enter")).toBe(false);
      expect(card.press("Escape")).toBe(false);
      expect(card.isChecked("Claude Code")).toBe(false);
    } finally {
      composer.remove();
    }
  });

  it("takes no keys while another question owns them", () => {
    const card = mountCard(singleSelectQuestion);

    expect(card.press("1", { code: "Digit1" })).toBe(false);
    expect(card.isChecked("Claude Code")).toBe(false);
  });
});
