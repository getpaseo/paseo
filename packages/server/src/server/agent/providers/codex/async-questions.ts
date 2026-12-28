import { z } from "zod";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  ToolCallTimelineItem,
} from "../../agent-sdk-types.js";

import { questionDecision, readQuestionAnswer } from "../question-decisions.js";

const QuestionSchema = z.object({
  title: z.string().trim().min(1),
  options: z.array(z.string().min(1)).nullish(),
  isSecret: z.boolean().optional(),
});
const ItemSchema = z.object({
  type: z.literal("agentMessage"),
  id: z.string().min(1),
  delivery: z.literal("async"),
  questions: z.array(QuestionSchema).min(1),
});
const RecordSchema = z.object({
  item: ItemSchema,
  replyClientMessageId: z.string().optional(),
  resolution: z
    .union([z.literal("dismissed"), z.literal("cancelled"), z.array(z.string())])
    .optional(),
});
type QuestionRecord = z.infer<typeof RecordSchema>;

function requestId(itemId: string): string {
  return `permission-${itemId}`;
}

function questionFields(record: QuestionRecord) {
  return record.item.questions.map((question, index) => ({
    id: String(index),
    header: `Question ${index + 1}`,
    question: question.title,
    options: (question.options ?? []).map((label) => ({ label })),
    ...(question.isSecret ? { isSecret: true } : {}),
    isOther: true,
  }));
}

function toPermission(record: QuestionRecord): AgentPermissionRequest {
  return {
    id: requestId(record.item.id),
    provider: "codex",
    name: "request_user_input_async",
    kind: "question",
    title: "Question",
    input: {
      questions: questionFields(record),
    },
  };
}

function toTimeline(record: QuestionRecord): ToolCallTimelineItem {
  const answers = Array.isArray(record.resolution) ? record.resolution : undefined;
  let suffix = "";
  if (record.resolution === "dismissed") suffix = "\n\nDismissed";
  if (record.resolution === "cancelled") suffix = "\n\nCancelled";
  return {
    type: "tool_call",
    callId: record.item.id,
    name: "request_user_input_async",
    status: "completed",
    error: null,
    metadata: {
      ...(record.replyClientMessageId
        ? { questionReplyClientMessageId: record.replyClientMessageId }
        : {}),
      questionDecisions: record.item.questions.map((question, index) =>
        questionDecision(
          String(index),
          question.title,
          answers && index in answers ? [answers[index]!] : undefined,
          record.resolution === "cancelled" || record.resolution === "dismissed"
            ? record.resolution
            : "unresolved",
          question.isSecret,
        ),
      ),
    },
    detail: {
      type: "plain_text",
      icon: "brain",
      text:
        record.item.questions
          .map((question, index) =>
            question.isSecret
              ? "[Secret question]"
              : [question.title, answers ? answers[index] : (question.options ?? []).join(", ")]
                  .filter(Boolean)
                  .join("\n"),
          )
          .join("\n\n") + suffix,
    },
  };
}

export function codexAsyncQuestionToTimeline(item: unknown): ToolCallTimelineItem | null {
  const parsed = ItemSchema.safeParse(item);
  return parsed.success ? toTimeline({ item: parsed.data }) : null;
}

/** Codex emits these as completed messages; the outstanding answer belongs to the session. */
export class CodexAsyncQuestions {
  private readonly records = new Map<string, QuestionRecord>();

  constructor(saved: unknown) {
    const parsed = z.array(RecordSchema).safeParse(saved);
    if (parsed.success) {
      for (const record of parsed.data) this.records.set(requestId(record.item.id), record);
    }
  }

  receive(item: unknown): AgentPermissionRequest | null {
    const parsed = ItemSchema.safeParse(item);
    if (!parsed.success || this.records.has(requestId(parsed.data.id))) return null;
    const record = { item: parsed.data };
    this.records.set(requestId(parsed.data.id), record);
    return toPermission(record);
  }

  pending(): AgentPermissionRequest[] {
    return Array.from(this.records.values())
      .filter((record) => record.resolution === undefined)
      .map(toPermission);
  }

  hasPending(id: string): boolean {
    const record = this.records.get(id);
    return record !== undefined && record.resolution === undefined;
  }

  prepareResponse(
    id: string,
    response: AgentPermissionResponse,
  ): { prompt?: string; complete: (clientMessageId?: string) => ToolCallTimelineItem } {
    const record = this.records.get(id);
    if (!record || record.resolution !== undefined)
      throw new Error("Question is no longer pending");
    let resolution: QuestionRecord["resolution"] =
      response.behavior === "deny" && response.interrupt ? "cancelled" : "dismissed";
    let prompt: string | undefined;
    if (response.behavior === "allow") {
      const fields = questionFields(record);
      resolution = record.item.questions.map((_, index) => {
        const raw = readQuestionAnswer(response.updatedInput, fields, index);
        const answer = typeof raw === "string" ? raw.trim() : "";
        if (!answer) throw new Error(`Answer Question ${index + 1} before submitting`);
        return answer;
      });
      const values = resolution;
      prompt =
        "Answers to your questions:\n\n" +
        record.item.questions
          .map((question, index) => `${question.title}\n${values[index]}`)
          .join("\n\n");
    }
    return {
      prompt,
      complete: (clientMessageId) => {
        if (clientMessageId !== undefined) record.replyClientMessageId = clientMessageId;
        record.resolution = resolution;
        return toTimeline(record);
      },
    };
  }

  timeline(itemId: string): ToolCallTimelineItem | null {
    const record = this.records.get(requestId(itemId));
    return record ? toTimeline(record) : null;
  }

  retain(itemIds: ReadonlySet<string>): string[] {
    const removedPendingIds: string[] = [];
    for (const [id, record] of this.records) {
      if (itemIds.has(record.item.id)) continue;
      this.records.delete(id);
      if (record.resolution === undefined) removedPendingIds.push(id);
    }
    return removedPendingIds;
  }

  serialize(): unknown {
    return Array.from(this.records.values(), (record) => {
      const { resolution, item } = record;
      if (!Array.isArray(resolution)) return record;
      return {
        ...record,
        resolution: resolution.map((value, index) =>
          item.questions[index]?.isSecret ? "" : value,
        ),
      };
    });
  }
}
