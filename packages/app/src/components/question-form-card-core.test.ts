import { describe, expect, test } from "vitest";
import {
  areQuestionsAnswered,
  buildQuestionFormAnswers,
  parseQuestionFormQuestions,
  questionShowsTextInput,
  resolveDismissLabel,
  shouldSubmitEmptyOnDismiss,
} from "./question-form-card-core";

describe("question form card core", () => {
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

  test("folds wrapped question text back into flowing sentences", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "新分支怎么办\n？",
          header: "branch",
          options: [
            {
              label: "基于 #8343\n分支（推荐\n）",
              description: "包含 zcode\n-credentials\n.ts，合并顺序\n",
            },
            { label: "plain" },
          ],
          multiSelect: false,
        },
      ],
    });

    expect(questions?.[0]?.question).toBe("新分支怎么办 ？");
    expect(questions?.[0]?.options[0]?.label).toBe("基于 #8343 分支（推荐 ）");
    expect(questions?.[0]?.options[0]?.description).toBe("包含 zcode -credentials .ts，合并顺序");
  });

  test("submits the option text the agent sent, not the folded display copy", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "新分支怎么办？",
          header: "branch",
          options: [{ label: "基于 #8343\n分支（推荐）" }],
          multiSelect: false,
        },
      ],
    });

    if (!questions) throw new Error("questions did not parse");
    expect(questions[0]?.options[0]?.label).toBe("基于 #8343 分支（推荐）");
    expect(buildQuestionFormAnswers(questions, { 0: new Set([0]) }, {})).toEqual({
      branch: "基于 #8343\n分支（推荐）",
      "新分支怎么办？": "基于 #8343\n分支（推荐）",
    });
  });

  test("keeps the markdown structure of a question while folding its prose", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Pick one:\n\n- Alpha\n- Beta\n\nSome more\nwrapped prose.",
          header: "pick",
          options: [{ label: "plain" }],
          multiSelect: false,
        },
      ],
    });

    // A list is a list: folding its breaks would merge the items into one
    // line. A paragraph inside the list stays prose and folds.
    expect(questions?.[0]?.question).toBe(
      "Pick one:\n\n- Alpha\n- Beta\n\nSome more wrapped prose.",
    );
  });

  test("keeps the line boundaries of a fenced code block", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "Run this:\n\n```sh\nnpm run build\nnpm test\n```",
          header: "cmd",
          options: [{ label: "plain" }],
          multiSelect: false,
        },
      ],
    });

    // The code block's own lines are content, not wraps.
    expect(questions?.[0]?.question).toBe("Run this:\n\n```sh\nnpm run build\nnpm test\n```");
  });

  test("keeps a blank line as a paragraph break while folding lone breaks", () => {
    const questions = parseQuestionFormQuestions({
      questions: [
        {
          question: "First paragraph\n\nSecond paragraph",
          header: "paragraphs",
          options: [
            {
              label: "只存在于\nPR\n#8343\n（feat\n/zai）里",
              description: "one\r\ntwo",
            },
            { label: "plain text" },
          ],
          multiSelect: false,
        },
      ],
    });

    expect(questions?.[0]?.question).toBe("First paragraph\n\nSecond paragraph");
    expect(questions?.[0]?.options[0]?.label).toBe("只存在于 PR #8343 （feat /zai）里");
    expect(questions?.[0]?.options[0]?.description).toBe("one two");
    expect(questions?.[0]?.options[1]?.label).toBe("plain text");
  });
});
