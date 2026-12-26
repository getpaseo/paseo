import { describe, expect, it, test } from "vitest";
import {
  areQuestionsAnswered,
  buildQuestionFormAnswers,
  parseQuestionFormQuestions,
  questionShowsTextInput,
  resolveDismissLabel,
  resolveTextDirection,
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
});

describe("resolveTextDirection", () => {
  test.each([
    ["איזה מסד נתונים נשתמש בו?", "rtl"],
    ["أي قاعدة بيانات نستخدم؟", "rtl"],
    ["کدام پایگاه داده مناسب است؟", "rtl"],
    ["Which database should we use?", "ltr"],
    ["`code` איזה מסד נתונים נשתמש בו?", "rtl"],
    ["Redis איזה מסד נתונים נשתמש בו?", "rtl"],
    ["Which database for sessions (סשנים)?", "ltr"],
    ["ראו https://example.com/long/path וגם src/very/long/file.ts כאן", "rtl"],
    ["[בחירה בעברית](https://example.com/long/path) מתאימה", "rtl"],
    ["123 ١٢٣ ۱۲۳ !?", "ltr"],
    ["א a", "ltr"],
    ["א ַّ١", "rtl"],
    ["```typescript\nconst variable = true;\n``` איזה מסד נתונים נשתמש בו?", "rtl"],
    ["", "ltr"],
  ])("resolves %s as %s", (text, direction) => {
    expect(resolveTextDirection(text)).toBe(direction);
  });
});

const DIRECTION_CASES = [
  {
    title: "counts Han letters around an Arabic term as ltr",
    text: "是否要添加阿拉伯语（العربية）支持？",
    direction: "ltr" as const,
  },
  {
    title: "counts Hangul around a Hebrew term as ltr",
    text: "한국어 질문입니다 שלום",
    direction: "ltr" as const,
  },
  {
    title: "counts kana around an Arabic term as ltr",
    text: "これはテストです العربية",
    direction: "ltr" as const,
  },
  {
    title: "counts Cyrillic around an Arabic term as ltr",
    text: "Какой язык العربية",
    direction: "ltr" as const,
  },
  {
    title: "counts Greek around an Arabic term as ltr",
    text: "Ποια γλώσσα العربية",
    direction: "ltr" as const,
  },
  {
    title: "keeps slash-separated Yes/No in the direction count",
    text: "Yes/No (כן/לא)",
    direction: "ltr" as const,
  },
  {
    title: "keeps slash-separated and/or in the direction count",
    text: "and/or (כן/לא)",
    direction: "ltr" as const,
  },
  {
    title: "keeps a slash date like 1/2 in the direction count",
    text: "step1/2 (כן/לא)",
    direction: "ltr" as const,
  },
  {
    title: "still strips a relative source path inside Hebrew",
    text: "ראו src/app/x.ts כאן",
    direction: "rtl" as const,
  },
  {
    title: "still strips an absolute path inside Hebrew",
    text: "שלום /usr/lib/x",
    direction: "rtl" as const,
  },
  {
    title: "still strips a home path inside Hebrew",
    text: "שלום ~/foo/bar",
    direction: "rtl" as const,
  },
  {
    title: "still strips src/index.ts inside a short Hebrew sentence",
    text: "ראו src/index.ts כאן",
    direction: "rtl" as const,
  },
  {
    title: "still strips foo/bar.ts inside a short Hebrew sentence",
    text: "שלום foo/bar.ts",
    direction: "rtl" as const,
  },
  {
    title: "still strips example.com/docs inside a short Hebrew sentence",
    text: "ראו example.com/docs כאן",
    direction: "rtl" as const,
  },
  {
    title: "still strips node_modules/@scope/pkg inside a short Hebrew sentence",
    text: "ראו node_modules/@scope/pkg כאן",
    direction: "rtl" as const,
  },
  {
    title: "still strips a/b/c.ts inside a short Hebrew sentence",
    text: "אב a/b/c.ts",
    direction: "rtl" as const,
  },
  {
    title: "still strips ./x inside a short Hebrew sentence",
    text: "א ./x",
    direction: "rtl" as const,
  },
  {
    title: "still strips ../x inside a short Hebrew sentence",
    text: "א ../x",
    direction: "rtl" as const,
  },
  {
    title: "still strips a backslash drive path inside Hebrew",
    text: "שלום C:\\Users\\foo",
    direction: "rtl" as const,
  },
  {
    title: "still strips an http URL inside Hebrew",
    text: "ראו http://example.com/docs כאן",
    direction: "rtl" as const,
  },
  {
    title: "keeps a bare 1/2 token as ltr",
    text: "1/2",
    direction: "ltr" as const,
  },
];

describe("resolveTextDirection scripts and slash prose", () => {
  for (const c of DIRECTION_CASES) {
    it(c.title, () => {
      expect(resolveTextDirection(c.text)).toBe(c.direction);
    });
  }
});
