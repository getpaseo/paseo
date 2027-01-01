import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { within } from "@testing-library/dom";
import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { i18n as testI18n } from "@/i18n/i18next";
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
  followingOrStructured: Record<string, unknown>[] | boolean = [],
  structured = false,
): PendingPermission {
  const following = Array.isArray(followingOrStructured) ? followingOrStructured : [];
  const isStructured =
    typeof followingOrStructured === "boolean" ? followingOrStructured : structured;
  return {
    key: "perm-1",
    agentId: "agent-1",
    request: {
      id: "perm-1",
      provider: "claude",
      name: "AskUserQuestion",
      kind: "question",
      input: {
        questions: [question, ...following],
        ...(isStructured ? { answerFormat: "structured" } : {}),
      },
    },
  };
}

function mountCard(
  question: Record<string, unknown>,
  followingOrStructured: Record<string, unknown>[] | boolean = [],
  structured = false,
) {
  const onRespond = vi.fn<(response: AgentPermissionResponse) => void>();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <QuestionFormCard
        permission={buildPermission(question, followingOrStructured, structured)}
        onRespond={onRespond}
        isResponding={false}
        responseError={null}
      />,
    ),
  );
  mounted.push({ root, container });

  const view = within(container);
  const optionRole = question.multiSelect ? "checkbox" : "radio";
  const otherInput = () =>
    view.getByRole<HTMLInputElement>("textbox", { name: String(question.question) });
  const check = (label: string) =>
    act(() =>
      (
        view.queryByRole("radio", { name: label }) ?? view.getByRole("checkbox", { name: label })
      ).click(),
    );
  const checkAt = (index: number) => act(() => view.getAllByRole(optionRole)[index].click());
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
  const submittedInput = () => {
    const response = onRespond.mock.calls[0]?.[0];
    if (!response || response.behavior !== "allow") throw new Error("card did not submit");
    return response.updatedInput;
  };
  return {
    check,
    checkAt,
    type,
    otherInput,
    submit,
    submittedAnswers,
    submittedInput,
    view,
    onRespond,
  };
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
  it("keeps the Other field's focus ring inside the scrollable question body", () => {
    const card = mountCard(singleSelectQuestion);
    const input = card.otherInput();
    act(() => input.focus());

    const body = card.view.getByTestId("question-form-body");
    body.scrollTop = body.scrollHeight;
    const frame = input.parentElement!;
    const style = getComputedStyle(frame);
    const ring = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
    expect(ring).toBeGreaterThan(0);

    const field = frame.getBoundingClientRect();
    const viewport = body.getBoundingClientRect();
    expect(field.left - ring).toBeGreaterThanOrEqual(viewport.left);
    expect(field.right + ring).toBeLessThanOrEqual(viewport.right);
    expect(field.bottom + ring).toBeLessThanOrEqual(viewport.bottom);
  });

  it.each([true, false])(
    "submits structured identities for colliding labels (multiSelect=%s)",
    (multiSelect) => {
      const card = mountCard(
        {
          question: "Colors?",
          header: "Colors",
          multiSelect,
          allowOther: true,
          options: [
            { id: "combined", label: "Red, Blue" },
            { id: "red", label: "Red" },
            { id: "blue", label: "Blue" },
            { id: "duplicate", label: "Red" },
          ],
        },
        true,
      );
      card.checkAt(3);
      if (multiSelect) {
        card.checkAt(2);
        card.type("Red, Blue");
      }
      card.submit();
      expect(card.submittedInput()?.questionAnswers).toEqual({
        Colors: {
          selectedOptionIds: multiSelect ? ["duplicate", "blue"] : ["duplicate"],
          ...(multiSelect ? { otherText: "Red, Blue" } : {}),
        },
      });
    },
  );

  it("keeps a custom single-select answer equal to an option label as free text", () => {
    const card = mountCard(
      {
        question: "Colors?",
        header: "Colors",
        multiSelect: false,
        allowOther: true,
        options: [{ id: "red", label: "Red" }],
      },
      true,
    );
    card.check("Red");
    card.type("Red");
    card.submit();
    expect(card.submittedInput()?.questionAnswers).toEqual({
      Colors: {
        selectedOptionIds: [],
        otherText: "Red",
      },
    });
  });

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
  it("selects radio and checkbox answers with Enter without submitting", async () => {
    const card = mountCard(singleSelectQuestion, [multiSelectQuestion]);
    act(() => card.view.getByRole<HTMLElement>("radio", { name: "Codex" }).focus());
    await userEvent.keyboard("{Enter}");
    expect(card.view.getByRole("radio", { name: "Codex" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(card.onRespond).not.toHaveBeenCalled();
    act(() => card.view.getByRole("button", { name: "Next" }).click());
    act(() => card.view.getByRole<HTMLElement>("checkbox", { name: "Apple" }).focus());
    await userEvent.keyboard("{Enter}");
    act(() => card.view.getByRole<HTMLElement>("checkbox", { name: "Cherry" }).focus());
    await userEvent.keyboard("{Enter}");
    expect(card.view.getByRole("checkbox", { name: "Apple" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(card.view.getByRole("checkbox", { name: "Cherry" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(card.onRespond).not.toHaveBeenCalled();
    card.submit();
    expect(card.submittedAnswers()).toEqual({
      Provider: "Codex",
      "Which provider?": "Codex",
      Fruits: "Apple, Cherry",
      "Which fruits do you like?": "Apple, Cherry",
    });
  });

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

  it("opens the next question at the top after scrolling down the previous one", () => {
    const tall = (question: string) => ({
      question,
      header: question,
      options: Array.from({ length: 40 }, (_, i) => ({ label: `${question} option ${i}` })),
      multiSelect: false,
    });
    const card = mountCard(tall("First tall"), [tall("Second tall")]);
    const body = () => card.view.getByTestId("question-form-body");
    card.check("First tall option 0");
    act(() => {
      body().scrollTop = 500;
    });
    act(() => card.view.getByRole("button", { name: "Next" }).click());
    expect(body().scrollTop).toBe(0);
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
