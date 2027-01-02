import {
  decodeQuestionCardAnswer,
  encodeQuestionCardOptions,
  type AcpRequestContext,
} from "@getpaseo/plugin/server/acp";
import { z } from "zod";

const requestSchema = z.object({
  questions: z.array(
    z.object({
      question: z.string(),
      options: z.array(z.object({ label: z.string(), description: z.string().nullish() })),
      multiSelect: z.boolean().nullish(),
    }),
  ),
});

const answersSchema = z.record(z.string(), z.unknown()).catch({});

type AskedQuestion = z.infer<typeof requestSchema>["questions"][number];

// Grok's name for an answer the user typed; the text itself goes in the question's notes.
const OTHER = "Other";

interface CardQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string }>;
  /** Each card label's original Grok label. */
  labels: ReadonlyMap<string, string>;
}

function toCardQuestion(asked: AskedQuestion, header: string): CardQuestion {
  const multiSelect = asked.multiSelect === true;
  const encoded = encodeQuestionCardOptions(asked.options, {
    multiSelect,
    getLabel: (option) => option.label,
    getDescription: (option) => option.description,
    getValue: (option) => option.label,
  });
  return {
    question: asked.question,
    header,
    multiSelect,
    options: encoded.options,
    labels: encoded.valuesByLabel,
  };
}

interface Answer {
  value: string | string[];
  notes?: string;
}

function readAnswer({ multiSelect, labels }: CardQuestion, answer: string): Answer {
  const decoded = decodeQuestionCardAnswer({ multiSelect, valuesByLabel: labels, answer });
  if (!multiSelect) {
    return decoded.other !== undefined
      ? { value: OTHER, notes: decoded.other }
      : { value: decoded.values[0]! };
  }
  return decoded.other
    ? { value: [...decoded.values, OTHER], notes: decoded.other }
    : { value: decoded.values };
}

/** Shows Grok's questions on the question card and replies with what the user chose. */
export async function askGrokQuestions(params: unknown, context: AcpRequestContext) {
  const { questions } = requestSchema.parse(params);
  const cards = questions.map((asked, index) =>
    toCardQuestion(asked, questions.length === 1 ? "Question" : `Question ${index + 1}`),
  );
  const response = await context.promptPermission({
    name: "AskUserQuestion",
    kind: "question",
    input: {
      questions: cards.map(({ question, header, options, multiSelect }) => ({
        question,
        header,
        options,
        multiSelect,
        allowOther: true,
      })),
    },
  });
  if (response.behavior === "deny") return { outcome: "cancelled" };

  const submitted = answersSchema.parse(response.updatedInput?.answers);
  const answered = cards.flatMap((card) => {
    const answer = submitted[card.header];
    if (typeof answer !== "string") return [];
    return [{ question: card.question, ...readAnswer(card, answer) }];
  });
  // An allow from the CLI or another agent can carry no answers, which chooses nothing.
  if (answered.length === 0) return { outcome: "cancelled" };
  // Grok reads both maps by the question's text.
  const answers = Object.fromEntries(answered.map(({ question, value }) => [question, value]));
  const noted = answered.flatMap(({ question, notes }) => (notes ? [{ question, notes }] : []));
  const annotations = Object.fromEntries(noted.map(({ question, notes }) => [question, { notes }]));
  const reply = { outcome: "accepted", answers };
  return noted.length > 0 ? { ...reply, annotations } : reply;
}
