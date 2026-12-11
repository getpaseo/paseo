import { describe, expect, test } from "vitest";
import {
  areQuestionsAnswered,
  buildQuestionFormAnswers,
  buildQuestionFormAnswerInput,
  parseQuestionFormQuestions,
  questionShowsTextInput,
  resolveDismissLabel,
  shouldSubmitEmptyOnDismiss,
} from "./question-form-card-core";

describe("question form card core", () => {
  test("keeps the existing answer contract for unmarked question requests", () => {
    const input = {
      questions: [
        { question: "Colors?", header: "Colors", options: [{ label: "Red" }], multiSelect: false },
      ],
    };
    const questions = parseQuestionFormQuestions(input);
    if (!questions) throw new Error("questions did not parse");
    expect(
      buildQuestionFormAnswerInput({
        input,
        questions,
        selections: { 0: new Set([0]) },
        otherTexts: {},
      }),
    ).toEqual({
      ...input,
      answers: { Colors: "Red" },
    });
  });

  test.each([true, false])(
    "preserves option IDs and separate text for structured multiSelect=%s",
    (multiSelect) => {
      const input = {
        answerFormat: "structured",
        questions: [
          {
            question: "Colors?",
            header: "Colors",
            multiSelect,
            allowOther: true,
            options: [
              { id: "combined", label: "Red, Blue" },
              { id: "red", label: "Red" },
              { id: "blue", label: "Blue" },
              { id: "red-duplicate", label: "Red" },
            ],
          },
        ],
      };
      const questions = parseQuestionFormQuestions(input);
      if (!questions) throw new Error("questions did not parse");
      const selections = { 0: new Set(multiSelect ? [1, 2, 3] : [3]) };
      expect(
        buildQuestionFormAnswerInput({ input, questions, selections, otherTexts: {} }),
      ).toEqual({
        ...input,
        questionAnswers: {
          Colors: {
            selectedOptionIds: multiSelect ? ["red", "blue", "red-duplicate"] : ["red-duplicate"],
          },
        },
      });
      expect(
        buildQuestionFormAnswerInput({
          input,
          questions,
          selections,
          otherTexts: { 0: " Red, Blue " },
        }),
      ).toEqual({
        ...input,
        questionAnswers: {
          Colors: {
            selectedOptionIds: multiSelect ? ["red", "blue", "red-duplicate"] : [],
            otherText: "Red, Blue",
          },
        },
      });
    },
  );

  test("treats optional input prompts as skippable empty answers", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Optional comment?",
          header: "Response",
          options: [],
          multiSelect: false,
          placeholder: "Optional comment (press Enter to skip)...",
          allowEmpty: true,
          dismissLabel: "Skip",
        },
      ],
    });

    if (!questions) throw new Error("questions did not parse");
    expect(areQuestionsAnswered(questions, {}, {})).toBe(true);
    expect(buildQuestionFormAnswers(questions, {}, {})).toEqual({
      Response: "",
      "Optional comment?": "",
    });
    expect(shouldSubmitEmptyOnDismiss(questions)).toBe(true);
    expect(resolveDismissLabel(questions)).toBe("Skip");
  });

  test("requires a selection for option-only questions", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Pick one",
          header: "Response",
          options: [{ label: "A" }, { label: "B" }],
          multiSelect: false,
        },
      ],
    });

    if (!questions) throw new Error("questions did not parse");
    const [question] = questions;
    if (!question) throw new Error("question missing");
    expect(questionShowsTextInput(question)).toBe(false);
    expect(areQuestionsAnswered(questions, {}, { 0: "freeform" })).toBe(false);
    expect(areQuestionsAnswered(questions, { 0: new Set([1]) }, {})).toBe(true);
    expect(buildQuestionFormAnswers(questions, { 0: new Set([1]) }, {})).toEqual({
      Response: "B",
      "Pick one": "B",
    });
  });

  test("keeps checked options and appends the other answer for multi-select", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Which fruits do you like?",
          header: "Fruits",
          options: [{ label: "Apple" }, { label: "Banana" }, { label: "Cherry" }],
          multiSelect: true,
          allowOther: true,
        },
      ],
    });

    if (!questions) throw new Error("questions did not parse");
    expect(buildQuestionFormAnswers(questions, { 0: new Set([0, 2]) }, { 0: " durian " })).toEqual({
      Fruits: "Apple, Cherry, durian",
      "Which fruits do you like?": "Apple, Cherry, durian",
    });
    expect(buildQuestionFormAnswers(questions, { 0: new Set([0, 2]) }, {})).toEqual({
      Fruits: "Apple, Cherry",
      "Which fruits do you like?": "Apple, Cherry",
    });
    expect(buildQuestionFormAnswers(questions, { 0: new Set() }, { 0: "durian" })).toEqual({
      Fruits: "durian",
      "Which fruits do you like?": "durian",
    });
    expect(buildQuestionFormAnswers(questions, {}, { 0: "durian" })).toEqual({
      Fruits: "durian",
      "Which fruits do you like?": "durian",
    });
  });

  test("replaces the selected option with the other answer for single-select", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Which provider?",
          header: "Provider",
          options: [{ label: "Claude Code" }, { label: "Codex" }],
          multiSelect: false,
          allowOther: true,
        },
      ],
    });

    if (!questions) throw new Error("questions did not parse");
    expect(buildQuestionFormAnswers(questions, { 0: new Set([1]) }, { 0: "OpenCode" })).toEqual({
      Provider: "OpenCode",
      "Which provider?": "OpenCode",
    });
    expect(buildQuestionFormAnswers(questions, { 0: new Set([1]) }, {})).toEqual({
      Provider: "Codex",
      "Which provider?": "Codex",
    });
  });

  test("shows text input for explicit other questions", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Pick or type",
          header: "Response",
          options: [{ label: "A" }],
          isOther: true,
          multiSelect: false,
        },
      ],
    });

    if (!questions) throw new Error("questions did not parse");
    const [question] = questions;
    if (!question) throw new Error("question missing");
    expect(questionShowsTextInput(question)).toBe(true);
    expect(areQuestionsAnswered(questions, {}, { 0: "custom" })).toBe(true);
    expect(buildQuestionFormAnswers(questions, {}, { 0: "custom" })).toEqual({
      Response: "custom",
      "Pick or type": "custom",
    });
  });

  test("shows text input for questions that allow other answers", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Pick or type",
          header: "Response",
          options: [{ label: "A" }],
          allowOther: true,
          multiSelect: false,
        },
      ],
    });

    if (!questions) throw new Error("questions did not parse");
    const [question] = questions;
    if (!question) throw new Error("question missing");
    expect(questionShowsTextInput(question)).toBe(true);
    expect(areQuestionsAnswered(questions, {}, { 0: "custom" })).toBe(true);
    expect(buildQuestionFormAnswers(questions, {}, { 0: "custom" })).toEqual({
      Response: "custom",
      "Pick or type": "custom",
    });
  });

  test("keeps option previews so options can be compared", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Which layout?",
          header: "Layout",
          options: [
            {
              label: "Tabs",
              description: "One tab per section",
              preview: "<Tabs>\n  <Tab />\n</Tabs>",
            },
            { label: "Single page" },
          ],
          multiSelect: false,
        },
      ],
    });

    expect(questions?.[0]?.options).toEqual([
      { label: "Tabs", description: "One tab per section", preview: "<Tabs>\n  <Tab />\n</Tabs>" },
      { label: "Single page", description: undefined, preview: undefined },
    ]);
  });
  test("keeps each answer when questions share a header", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Did the check pass?",
          header: "Check",
          options: [{ label: "Passed" }, { label: "Something failed" }],
          multiSelect: false,
        },
        {
          question: "Roll it out?",
          header: "Check",
          options: [{ label: "Yes" }, { label: "Not yet" }],
          multiSelect: false,
        },
      ],
    });

    if (!questions) throw new Error("questions did not parse");
    const answers = buildQuestionFormAnswers(questions, { 0: new Set([0]), 1: new Set([1]) }, {});
    expect(answers["Did the check pass?"]).toBe("Passed");
    expect(answers["Roll it out?"]).toBe("Not yet");
  });
});
