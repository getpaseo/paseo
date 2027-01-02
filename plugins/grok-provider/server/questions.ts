import type { AcpRequestContext } from "@getpaseo/plugin/server/acp";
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

const CANCELLED = { outcome: "cancelled" };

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

// The card joins multi-select labels with ", ", so a label containing it would read as two.
function multiSelectLabel(label: string, taken: ReadonlyMap<string, string>): string {
  const safe = label.replace(/,\s+/g, ",");
  let unique = safe;
  for (let copy = 2; taken.has(unique); copy += 1) unique = `${safe} (${copy})`;
  return unique;
}

function toCardQuestion(asked: AskedQuestion, header: string): CardQuestion {
  const multiSelect = asked.multiSelect === true;
  const labels = new Map<string, string>();
  const options = asked.options.map(({ label, description }) => {
    const cardLabel = multiSelect ? multiSelectLabel(label, labels) : label;
    labels.set(cardLabel, label);
    return description ? { label: cardLabel, description } : { label: cardLabel };
  });
  return { question: asked.question, header, multiSelect, options, labels };
}

interface Answer {
  value: string | string[];
  notes?: string;
}

function readAnswer({ multiSelect, labels }: CardQuestion, answer: string): Answer {
  if (!multiSelect) {
    const label = labels.get(answer);
    return label === undefined ? { value: OTHER, notes: answer } : { value: label };
  }
  // The card sends the checked labels first, then anything typed.
  const parts = answer.split(", ");
  const picked: string[] = [];
  for (const part of parts) {
    const label = labels.get(part);
    if (label === undefined) break;
    picked.push(label);
  }
  const typed = parts.slice(picked.length).join(", ");
  return typed ? { value: [...picked, OTHER], notes: typed } : { value: picked };
}

/** Shows Grok's questions on the question card and replies with what the user chose. */
async function askGrokQuestions(params: unknown, context: AcpRequestContext) {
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
  if (response.behavior === "deny") return CANCELLED;

  const submitted = answersSchema.parse(response.updatedInput?.answers);
  const answered = cards.flatMap((card) => {
    const answer = submitted[card.header];
    if (typeof answer !== "string") return [];
    return [{ question: card.question, ...readAnswer(card, answer) }];
  });
  // An allow from the CLI or another agent can carry no answers, which chooses nothing.
  if (answered.length === 0) return CANCELLED;
  // Grok reads both maps by the question's text.
  const answers = Object.fromEntries(answered.map(({ question, value }) => [question, value]));
  const noted = answered.flatMap(({ question, notes }) => (notes ? [{ question, notes }] : []));
  const annotations = Object.fromEntries(noted.map(({ question, notes }) => [question, { notes }]));
  const reply = { outcome: "accepted", answers };
  return noted.length > 0 ? { ...reply, annotations } : reply;
}

export const grokQuestionRequest = { answer: askGrokQuestions, refusal: CANCELLED };
