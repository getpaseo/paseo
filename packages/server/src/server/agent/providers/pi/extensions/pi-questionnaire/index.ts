import { z } from "zod";
import type { PiExtension } from "../contract.js";
import { isRecord, PiPermissionResponseError } from "../../extension-ui-answer.js";
import { QUESTIONNAIRE_DIALOG_PREFIX, questionnaireRuntimeBridge } from "./runtime-bridge.js";

export { QUESTIONNAIRE_DIALOG_PREFIX } from "./runtime-bridge.js";

const Questions = z
  .array(
    z.object({
      id: z.string().min(1),
      label: z.string(),
      prompt: z.string(),
      options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
      multiSelect: z.boolean(),
      allowOther: z.boolean(),
    }),
  )
  .min(1)
  .refine(
    (questions) =>
      new Set(questions.map((question) => question.id)).size === questions.length &&
      questions.every(
        (question) => question.id.trim() && (question.options.length || question.allowOther),
      ),
  );
const Responses = z.array(
  z.object({
    selectedOptions: z.array(z.number().int().nonnegative()),
    otherText: z.string(),
  }),
);

export const piQuestionnaire: PiExtension = {
  id: "pi-questionnaire",
  runtimeBridge: questionnaireRuntimeBridge,
  createSession() {
    return {
      mapDialog(dialog, provider) {
        if (
          dialog.method !== "select" ||
          typeof dialog.title !== "string" ||
          !dialog.title.startsWith(QUESTIONNAIRE_DIALOG_PREFIX)
        )
          return undefined;
        let raw: unknown;
        try {
          raw = JSON.parse(dialog.title.slice(QUESTIONNAIRE_DIALOG_PREFIX.length));
        } catch {
          return { type: "response", response: { cancelled: true } };
        }
        const parsed = Questions.safeParse(raw);
        if (!parsed.success) return { type: "response", response: { cancelled: true } };
        const questions = parsed.data;
        return {
          type: "permission",
          request: {
            id: dialog.id,
            provider,
            name: "Pi questionnaire",
            kind: "question",
            title: "Questionnaire",
            input: {
              includeStructuredAnswers: true,
              questions: questions.map((question, index) => ({
                // The form also keys its React blocks by question text. A position
                // keeps identical prompts distinct without changing the tab label.
                question: `${index + 1}. ${question.prompt}`,
                header: question.label,
                options: question.options,
                multiSelect: question.multiSelect,
                allowOther: question.allowOther,
              })),
            },
            metadata: { piQuestionnaireVersion: 1, questionnaireQuestions: questions },
          },
        };
      },
      respondToPermission(request, response) {
        if (request.metadata?.piQuestionnaireVersion !== 1) return undefined;
        if (response.behavior === "deny")
          return { responses: [{ id: request.id, response: { cancelled: true } }] };
        const questions = Questions.parse(request.metadata.questionnaireQuestions);
        const raw = response.updatedInput?.questionResponses;
        const legacyAnswers = response.updatedInput?.answers;
        if (
          raw === undefined &&
          isRecord(legacyAnswers) &&
          questions.every((question, index) => {
            const answer = legacyAnswers[`${index + 1}. ${question.prompt}`];
            return typeof answer === "string" && answer.trim().length > 0;
          })
        ) {
          // COMPAT(piQuestionnaireResponses): older apps send only joined display
          // strings. Let Pi use standard dialogs rather than guess at commas or duplicates.
          return {
            responses: [
              { id: request.id, response: { value: JSON.stringify({ status: "unsupported" }) } },
            ],
          };
        }
        const parsed = Responses.safeParse(raw);
        if (!parsed.success || parsed.data.length !== questions.length) {
          throw new PiPermissionResponseError(
            "Pi questionnaire requires answers for every question in updatedInput.questionResponses.",
          );
        }
        const responses = parsed.data.map((answer, index) => {
          const question = questions[index];
          const selected = answer.selectedOptions;
          const otherText = answer.otherText.trim();
          if (
            new Set(selected).size !== selected.length ||
            selected.some((option) => option >= question.options.length) ||
            (otherText && !question.allowOther) ||
            (!question.multiSelect &&
              (selected.length > 1 || (selected.length > 0 && otherText))) ||
            (!selected.length && !otherText)
          ) {
            throw new PiPermissionResponseError(
              `Pi questionnaire answer ${index + 1} is invalid or incomplete; choose an offered option or an allowed custom answer.`,
            );
          }
          return { selectedOptions: [...selected].sort((a, b) => a - b), otherText };
        });
        return {
          responses: [
            {
              id: request.id,
              response: { value: JSON.stringify({ status: "submitted", responses }) },
            },
          ],
        };
      },
    };
  },
};
