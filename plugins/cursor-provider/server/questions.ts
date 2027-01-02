import type { AcpRequestContext } from "@getpaseo/plugin/server/acp";
import { z } from "zod";

const requestSchema = z.object({
  title: z.string().nullish(),
  questions: z
    .array(
      z.object({
        id: z.string(),
        prompt: z.string(),
        allowMultiple: z.boolean().nullish(),
        options: z.array(z.object({ id: z.string(), label: z.string() })).min(1),
      }),
    )
    .min(1),
});

const answersSchema = z.record(z.string(), z.unknown()).catch({});

type CursorQuestion = z.infer<typeof requestSchema>["questions"][number];

interface CardQuestion {
  id: string;
  question: string;
  header: string;
  multiSelect: boolean;
  options: Array<{ label: string }>;
  optionIdByLabel: ReadonlyMap<string, string>;
}

// The question card joins multi-select labels with ", ", so a label containing it would split into two.
function multiSelectLabel(label: string, taken: ReadonlyMap<string, string>): string {
  const safe = label.replace(/,\s+/g, ",");
  let unique = safe;
  for (let copy = 2; taken.has(unique); copy += 1) {
    unique = `${safe} (${copy})`;
  }
  return unique;
}

function toCardQuestion(question: CursorQuestion, header: string): CardQuestion {
  const multiSelect = question.allowMultiple === true;
  const optionIdByLabel = new Map<string, string>();
  const options = question.options.map((option) => {
    const cardLabel = multiSelect ? multiSelectLabel(option.label, optionIdByLabel) : option.label;
    optionIdByLabel.set(cardLabel, option.id);
    return { label: cardLabel };
  });
  return {
    id: question.id,
    question: question.prompt,
    header,
    multiSelect,
    options,
    optionIdByLabel,
  };
}

function readSelectedOptionIds(card: CardQuestion, answer: string): string[] {
  if (!card.multiSelect) {
    const optionId = card.optionIdByLabel.get(answer);
    return optionId === undefined ? [] : [optionId];
  }
  const selected: string[] = [];
  for (const part of answer.split(", ")) {
    const optionId = card.optionIdByLabel.get(part);
    if (optionId !== undefined && !selected.includes(optionId)) {
      selected.push(optionId);
    }
  }
  return selected;
}

export type CursorQuestionReply =
  | { outcome: { outcome: "cancelled" } }
  | {
      outcome: {
        outcome: "answered";
        answers: Array<{ questionId: string; selectedOptionIds: string[] }>;
      };
    };

/** Shows Cursor's `cursor/ask_question` request on the question card and replies with selected IDs. */
export async function askCursorQuestions(
  params: unknown,
  context: AcpRequestContext,
): Promise<CursorQuestionReply> {
  const { title, questions } = requestSchema.parse(params);
  const cards = questions.map((question, index) =>
    toCardQuestion(
      question,
      questions.length === 1 ? title?.trim() || "Question" : `Question ${index + 1}`,
    ),
  );
  const response = await context.promptPermission({
    name: "AskQuestion",
    kind: "question",
    input: {
      questions: cards.map(({ question, header, options, multiSelect }) => ({
        question,
        header,
        options,
        multiSelect,
        allowOther: false,
      })),
    },
  });
  if (response.behavior === "deny") {
    return { outcome: { outcome: "cancelled" as const } };
  }

  const submitted = answersSchema.parse(response.updatedInput?.answers);
  const answers = cards.flatMap((card) => {
    const raw = submitted[card.header];
    if (typeof raw !== "string") return [];
    const selectedOptionIds = readSelectedOptionIds(card, raw);
    if (selectedOptionIds.length === 0) return [];
    return [{ questionId: card.id, selectedOptionIds }];
  });
  if (answers.length === 0) {
    return { outcome: { outcome: "cancelled" as const } };
  }
  return { outcome: { outcome: "answered" as const, answers } };
}
