import { useCallback, useEffect, useMemo, useReducer } from "react";
import { useTranslation } from "react-i18next";
import type { AttachmentMetadata, ComposerAttachment } from "@/attachments/types";
import {
  resolveComposerAttachmentSubmitFormat,
  splitComposerAttachmentsForSubmit,
} from "@/composer/attachments/submit";
import { SubmitErrorShownByCaller } from "@/composer/submit";
import { isActiveCreateFlowForDraft, useCreateFlowStore } from "@/stores/create-flow-store";
import { handoffCreatedAgentMessageSubmission } from "@/composer/submission/writer";
import { useSessionStore } from "@/stores/session-store";
import { createUserMessage } from "@/types/stream";
import type { AgentAttachment } from "@getpaseo/protocol/messages";

interface CreateAttempt {
  clientMessageId: string;
  text: string;
  timestamp: Date;
  images?: AttachmentMetadata[];
  attachments?: AgentAttachment[];
}

export interface DraftValidationError {
  code: string;
  message: string;
}

type DraftError =
  | { kind: "message"; message: string }
  | { kind: "validation"; context: SubmitContext; code: string };

type LocalDraftAgentMachineState<TDraftAgent> =
  | { tag: "draft"; error: DraftError | null }
  | { tag: "creating"; attempt: CreateAttempt; draftAgent: TDraftAgent };

type DraftAgentMachineState<TDraftAgent> =
  | { tag: "draft"; errorMessage: string }
  | { tag: "creating"; attempt: CreateAttempt; draftAgent: TDraftAgent };

type DraftAgentMachineEvent<TDraftAgent> =
  | { type: "DRAFT_SET_ERROR"; message: string }
  | { type: "DRAFT_SET_VALIDATION_ERROR"; context: SubmitContext; code: string }
  | { type: "CLEAR_VALIDATION_ERROR"; error: DraftError }
  | { type: "DISMISS_ERROR" }
  | { type: "SUBMIT"; attempt: CreateAttempt; draftAgent: TDraftAgent }
  | { type: "CREATE_FAILED" };

function assertNever(value: never): never {
  throw new Error(`Unhandled state: ${JSON.stringify(value)}`);
}

function reducer<TDraftAgent>(
  state: LocalDraftAgentMachineState<TDraftAgent>,
  event: DraftAgentMachineEvent<TDraftAgent>,
): LocalDraftAgentMachineState<TDraftAgent> {
  switch (event.type) {
    case "DRAFT_SET_ERROR": {
      if (state.tag !== "draft") {
        return state;
      }
      return {
        tag: "draft",
        error: event.message ? { kind: "message", message: event.message } : null,
      };
    }
    case "DRAFT_SET_VALIDATION_ERROR": {
      if (state.tag !== "draft") {
        return state;
      }
      return {
        tag: "draft",
        error: { kind: "validation", context: event.context, code: event.code },
      };
    }
    case "CLEAR_VALIDATION_ERROR": {
      if (state.tag !== "draft" || state.error !== event.error) {
        return state;
      }
      return { tag: "draft", error: null };
    }
    case "DISMISS_ERROR": {
      // A remounted view can still be "creating" here while it shows the shared failure.
      return { tag: "draft", error: null };
    }
    case "SUBMIT": {
      return { tag: "creating", attempt: event.attempt, draftAgent: event.draftAgent };
    }
    case "CREATE_FAILED": {
      if (state.tag !== "creating") {
        return state;
      }
      // The shared attempt holds the request failure.
      return { tag: "draft", error: null };
    }
    default:
      return assertNever(event);
  }
}

function prepareCreateAttempt<TDraftAgent>(
  attempt: CreateAttempt,
  buildDraftAgent: (attempt: CreateAttempt) => TDraftAgent,
): DraftAgentMachineState<TDraftAgent> {
  try {
    return { tag: "creating", attempt, draftAgent: buildDraftAgent(attempt) };
  } catch (error) {
    return { tag: "draft", errorMessage: error instanceof Error ? error.message : String(error) };
  }
}

function prepareLocalCreateAttempt<TDraftAgent>(
  attempt: CreateAttempt,
  buildDraftAgent: (attempt: CreateAttempt) => TDraftAgent,
): LocalDraftAgentMachineState<TDraftAgent> {
  const prepared = prepareCreateAttempt(attempt, buildDraftAgent);
  if (prepared.tag === "creating") {
    return prepared;
  }
  return {
    tag: "draft",
    error: prepared.errorMessage ? { kind: "message", message: prepared.errorMessage } : null,
  };
}

interface CreateRequestResult<TCreateResult> {
  agentId: string | null;
  result: TCreateResult;
}

interface SubmitContext {
  text: string;
  attachments: ComposerAttachment[];
  cwd: string;
}

interface CreateRequestContext {
  attempt: CreateAttempt;
  text: string;
  images?: AttachmentMetadata[];
  attachments?: AgentAttachment[];
  cwd: string;
}

interface UseDraftAgentCreateFlowOptions<TDraftAgent, TCreateResult> {
  draftId: string;
  getPendingServerId: () => string | null;
  initialAttempt?: CreateAttempt | null;
  allowEmptyText?: boolean;
  validateBeforeSubmit?: (ctx: SubmitContext) => DraftValidationError | null;
  onBeforeSubmit?: (ctx: CreateRequestContext) => Promise<void> | void;
  onCreateStart?: () => void;
  createRequest: (ctx: CreateRequestContext) => Promise<CreateRequestResult<TCreateResult>>;
  buildDraftAgent: (attempt: CreateAttempt) => TDraftAgent;
  onCreateSuccess: (ctx: { result: TCreateResult; attempt: CreateAttempt }) => Promise<void> | void;
  onCreateError?: (error: Error) => void;
}

export function useDraftAgentCreateFlow<TDraftAgent, TCreateResult>({
  draftId,
  getPendingServerId,
  initialAttempt = null,
  allowEmptyText = false,
  validateBeforeSubmit,
  onBeforeSubmit,
  onCreateStart,
  createRequest,
  buildDraftAgent,
  onCreateSuccess,
  onCreateError,
}: UseDraftAgentCreateFlowOptions<TDraftAgent, TCreateResult>) {
  const { t } = useTranslation();
  const [localMachine, dispatch] = useReducer(
    reducer<TDraftAgent>,
    initialAttempt,
    (attempt): LocalDraftAgentMachineState<TDraftAgent> =>
      attempt
        ? prepareLocalCreateAttempt(attempt, buildDraftAgent)
        : {
            tag: "draft",
            error: null,
          },
  );

  const pending = useCreateFlowStore((state) => state.pendingByDraftId[draftId]);
  // Re-evaluate a failed pre-submit validation against live inputs so its message clears as soon
  // as the specific blocking condition (e.g. host connection, model catalog) resolves, without
  // morphing into an unrelated error or reappearing if the condition breaks again later.
  const activeValidationError = (() => {
    if (localMachine.tag !== "draft" || localMachine.error?.kind !== "validation") {
      return null;
    }
    const current = validateBeforeSubmit?.(localMachine.error.context) ?? null;
    if (!current || current.code !== localMachine.error.code) {
      return null;
    }
    return current.message;
  })();
  const resolvedValidationError =
    localMachine.tag === "draft" &&
    localMachine.error?.kind === "validation" &&
    activeValidationError === null
      ? localMachine.error
      : null;

  useEffect(() => {
    if (resolvedValidationError) {
      dispatch({ type: "CLEAR_VALIDATION_ERROR", error: resolvedValidationError });
    }
  }, [resolvedValidationError]);

  let localErrorMessage = "";
  if (localMachine.tag === "draft" && localMachine.error) {
    if (localMachine.error.kind === "validation") {
      localErrorMessage = activeValidationError ?? "";
    } else {
      localErrorMessage = localMachine.error.message;
    }
  }

  // Remounts can precede model hydration. Rebuild the preview when its inputs
  // arrive, and observe the original request's failure through shared state.
  const machine = useMemo<DraftAgentMachineState<TDraftAgent>>(() => {
    if (pending?.lifecycle === "abandoned") {
      // Request failures live on the attempt; input errors raised since then are local.
      return { tag: "draft", errorMessage: pending.errorMessage ?? localErrorMessage };
    }
    if (pending?.lifecycle === "active" && localMachine.tag === "draft" && initialAttempt) {
      return prepareCreateAttempt(initialAttempt, buildDraftAgent);
    }
    if (localMachine.tag === "creating") {
      return localMachine;
    }
    return { tag: "draft", errorMessage: localErrorMessage };
  }, [pending, localMachine, localErrorMessage, initialAttempt, buildDraftAgent]);

  const setPendingCreateAttempt = useCreateFlowStore((state) => state.setPending);
  const updatePendingAgentId = useCreateFlowStore((state) => state.updateAgentId);
  const markPendingCreateLifecycle = useCreateFlowStore((state) => state.markLifecycle);
  const dismissPendingCreateError = useCreateFlowStore((state) => state.dismissError);
  const formErrorMessage = machine.tag === "draft" ? machine.errorMessage : "";
  const isSubmitting = machine.tag === "creating";

  const draftAgent = machine.tag === "creating" ? machine.draftAgent : null;
  const rejectSubmission = useCallback((message: string): never => {
    dispatch({ type: "DRAFT_SET_ERROR", message });
    throw new SubmitErrorShownByCaller(message);
  }, []);
  const dismissFormError = useCallback(() => {
    dispatch({ type: "DISMISS_ERROR" });
    dismissPendingCreateError({ draftId });
  }, [dismissPendingCreateError, draftId]);
  const startCreateAttempt = useCallback(
    (attempt: CreateAttempt) => {
      const prepared = prepareCreateAttempt(attempt, buildDraftAgent);
      if (prepared.tag === "draft") {
        return rejectSubmission(prepared.errorMessage);
      }
      dispatch({ type: "SUBMIT", attempt, draftAgent: prepared.draftAgent });
    },
    [buildDraftAgent, rejectSubmission],
  );

  const runCreateAttempt = useCallback(
    async ({ attempt, cwd }: { attempt: CreateAttempt; cwd: string }) => {
      const pendingServerId = getPendingServerId();
      if (!pendingServerId) {
        return rejectSubmission(t("composer.errors.noHostSelected"));
      }

      try {
        await onBeforeSubmit?.({
          attempt,
          text: attempt.text,
          images: attempt.images,
          attachments: attempt.attachments,
          cwd,
        });
        const createResult = await createRequest({
          attempt,
          text: attempt.text,
          images: attempt.images,
          attachments: attempt.attachments,
          cwd,
        });

        if (createResult.agentId) {
          updatePendingAgentId({ draftId, agentId: createResult.agentId });
          handoffCreatedAgentMessageSubmission(
            pendingServerId,
            createResult.agentId,
            createUserMessage({
              clientMessageId: attempt.clientMessageId,
              text: attempt.text,
              timestamp: attempt.timestamp,
              images: attempt.images,
              attachments: attempt.attachments,
            }),
          );
          markPendingCreateLifecycle({ draftId, lifecycle: "sent" });
        }

        await onCreateSuccess({ result: createResult.result, attempt });
      } catch (error) {
        const resolved =
          error instanceof Error ? error : new Error(t("composer.errors.failedToCreateAgent"));
        dispatch({ type: "CREATE_FAILED" });
        markPendingCreateLifecycle({
          draftId,
          lifecycle: "abandoned",
          errorMessage: resolved.message,
        });
        onCreateError?.(resolved);
        throw new SubmitErrorShownByCaller(resolved.message, { cause: error });
      }
    },
    [
      createRequest,
      draftId,
      getPendingServerId,
      markPendingCreateLifecycle,
      onBeforeSubmit,
      onCreateError,
      onCreateSuccess,
      rejectSubmission,
      t,
      updatePendingAgentId,
    ],
  );

  const handleCreateFromInput = useCallback(
    async ({ text, attachments, cwd }: SubmitContext) => {
      const existing = useCreateFlowStore.getState().pendingByDraftId[draftId];
      if (
        isSubmitting ||
        isActiveCreateFlowForDraft({ pending: existing, serverId: getPendingServerId(), draftId })
      ) {
        throw new Error(t("composer.errors.alreadyLoading"));
      }

      // A new submission replaces the previous failure, including one held in the shared store.
      dismissFormError();
      const trimmedPrompt = text.trim();
      const pendingServerId = getPendingServerId();
      if (!pendingServerId) {
        return rejectSubmission(t("composer.errors.noHostSelected"));
      }
      const supportsForgeSearch =
        useSessionStore.getState().sessions[pendingServerId]?.serverInfo?.features?.forgeSearch ===
        true;
      const wirePayload = splitComposerAttachmentsForSubmit(attachments, {
        format: resolveComposerAttachmentSubmitFormat({
          supportsForgeAttachments: supportsForgeSearch,
        }),
      });
      const images = wirePayload.images;

      const hasAttachmentContent = images.length > 0 || wirePayload.attachments.length > 0;
      if (!trimmedPrompt && !hasAttachmentContent && !allowEmptyText) {
        return rejectSubmission(t("composer.errors.initialPromptRequired"));
      }

      const validationContext: SubmitContext = {
        text: trimmedPrompt,
        attachments,
        cwd,
      };
      const validationError = validateBeforeSubmit?.(validationContext);
      if (validationError) {
        dispatch({
          type: "DRAFT_SET_VALIDATION_ERROR",
          context: validationContext,
          code: validationError.code,
        });
        throw new SubmitErrorShownByCaller(validationError.message);
      }

      const attempt: CreateAttempt = {
        clientMessageId: `${draftId}:initial-message`,
        text: trimmedPrompt,
        timestamp: new Date(),
        ...(images.length > 0 ? { images } : {}),
        ...(wirePayload.attachments.length > 0 ? { attachments: wirePayload.attachments } : {}),
      };

      startCreateAttempt(attempt);
      setPendingCreateAttempt({
        draftId,
        serverId: pendingServerId,
        agentId: null,
        clientMessageId: attempt.clientMessageId,
        text: attempt.text,
        timestamp: attempt.timestamp.getTime(),
        ...(attempt.images && attempt.images.length > 0 ? { images: attempt.images } : {}),
        ...(attempt.attachments && attempt.attachments.length > 0
          ? { attachments: attempt.attachments }
          : {}),
      });

      onCreateStart?.();
      await runCreateAttempt({ attempt, cwd });
    },
    [
      allowEmptyText,
      dismissFormError,
      draftId,
      getPendingServerId,
      isSubmitting,
      onCreateStart,
      rejectSubmission,
      runCreateAttempt,
      setPendingCreateAttempt,
      startCreateAttempt,
      t,
      validateBeforeSubmit,
    ],
  );

  const continueCreateFromAttempt = useCallback(
    async ({ attempt, cwd }: { attempt: CreateAttempt; cwd: string }) => {
      if (!isSubmitting) {
        startCreateAttempt(attempt);
      }
      await runCreateAttempt({ attempt, cwd });
    },
    [isSubmitting, runCreateAttempt, startCreateAttempt],
  );

  return {
    machine,
    formErrorMessage,
    dismissFormError,
    isSubmitting,
    draftAgent,
    handleCreateFromInput,
    continueCreateFromAttempt,
  };
}

export type { CreateAttempt as DraftCreateAttempt };
