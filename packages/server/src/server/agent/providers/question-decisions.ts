import { z } from "zod";

const questionDecisionSchema = z.discriminatedUnion("state", [
  z.object({ id: z.string(), state: z.literal("withheld") }),
  z.object({
    id: z.string(),
    prompt: z.string(),
    state: z.literal("answered"),
    answers: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    id: z.string(),
    prompt: z.string(),
    state: z.enum(["unresolved", "skipped", "cancelled", "dismissed"]),
  }),
]);

export const questionDecisionsSchema = z.array(questionDecisionSchema).min(1);

export type QuestionDecision = z.infer<typeof questionDecisionSchema>;
type UnansweredState = "unresolved" | "skipped" | "cancelled" | "dismissed";

// Only exact native question tools may carry the private export representation.
export function isQuestionTool(name: string): boolean {
  return (
    name === "AskUserQuestion" ||
    name === "request_user_input_async" ||
    name === "request_user_input" ||
    name === "question"
  );
}

export function mergeQuestionDecisions(
  previous: unknown,
  next: unknown,
): QuestionDecision[] | undefined {
  const incoming = questionDecisionsSchema.safeParse(next).data;
  const existing = questionDecisionsSchema.safeParse(previous).data;
  if (!incoming || !existing) return incoming ?? existing;
  const byId = new Map(existing.map((decision) => [decision.id, decision]));
  for (const decision of incoming) {
    const old = byId.get(decision.id);
    if (old?.state === "withheld") continue;
    if (decision.state !== "withheld" && old) {
      if (old.state === "cancelled" || decision.state === "unresolved") continue;
      // A rate limit can cancel execution after the provider accepted the user's reply.
      if (old.state === "answered" && decision.state !== "answered") continue;
    }
    byId.set(decision.id, decision);
  }
  return [...byId.values()];
}

export function questionStateForToolStatus(status: string): UnansweredState {
  if (status === "canceled" || status === "cancelled" || status === "aborted") return "cancelled";
  return status === "failed" ? "dismissed" : "unresolved";
}

export function questionDecision(
  id: string,
  prompt: string,
  answers?: readonly string[],
  state: UnansweredState = "unresolved",
  secret = false,
): QuestionDecision {
  if (secret) return { id, state: "withheld" };
  if (state === "cancelled" || state === "dismissed") return { id, prompt, state };
  const values = answers?.filter((answer) => answer.trim() !== "");
  if (values?.length) return { id, prompt, state: "answered", answers: values };
  return { id, prompt, state: answers === undefined ? state : "skipped" };
}

// Old clients keyed replies by header and, more recently, also by full prompt.
export function readQuestionAnswer(
  input: Record<string, unknown> | undefined,
  questions: readonly { id: string; question: string; header?: string }[],
  index: number,
): unknown {
  const question = questions[index];
  if (!question) return undefined;
  const keyed = input?.answersByQuestionId;
  if (keyed && typeof keyed === "object" && !Array.isArray(keyed)) {
    return Object.hasOwn(keyed, question.id) ? Reflect.get(keyed, question.id) : undefined;
  }

  const legacy = input?.answers;
  if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) return undefined;
  for (const key of [question.id, question.question, question.header]) {
    if (
      key !== undefined &&
      Object.hasOwn(legacy, key) &&
      questions.filter((item) => [item.id, item.question, item.header].includes(key)).length === 1
    ) {
      return Reflect.get(legacy, key);
    }
  }
  return undefined;
}
