export interface PendingMessageSubmission {
  clientMessageId: string;
}

export function isQueuedDeliveryResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "deliveryStatus" in result &&
    result.deliveryStatus === "queued"
  );
}

export type MessageSubmissionRecord = PendingMessageSubmission & {
  providerAcknowledged: boolean;
  rpcSettled: boolean;
  pendingAttempts?: number;
  /** Preserve an existing history row without treating its presence as acceptance. */
  existingTimelineRow?: true;
};

const EMPTY_MESSAGE_SUBMISSIONS: readonly MessageSubmissionRecord[] = [];

export function getActiveMessageSubmissions(
  submissions: readonly MessageSubmissionRecord[] | null | undefined,
): readonly PendingMessageSubmission[] {
  return (submissions ?? EMPTY_MESSAGE_SUBMISSIONS).filter(
    (submission) => !submission.providerAcknowledged,
  );
}

export function hasActiveMessageSubmission(
  submissions: readonly MessageSubmissionRecord[] | null | undefined,
): boolean {
  return (submissions ?? EMPTY_MESSAGE_SUBMISSIONS).some(
    (submission) => !submission.providerAcknowledged,
  );
}

export function getSendingClientMessageIds(
  submissions: readonly MessageSubmissionRecord[] | null | undefined,
): string[] {
  return (submissions ?? [])
    .filter((submission) => !submission.providerAcknowledged)
    .map((submission) => submission.clientMessageId);
}

export type MessageSubmissionRejectionOutcome = "rejected" | "accepted" | "unknown";

export interface MessageSubmissionRejectionResult {
  submissions: MessageSubmissionRecord[];
  outcome: MessageSubmissionRejectionOutcome;
}

export function beginMessageSubmission(
  submissions: readonly MessageSubmissionRecord[],
  input: PendingMessageSubmission & { existingTimelineRow?: true },
): MessageSubmissionRecord[] {
  if (submissions.some((submission) => submission.clientMessageId === input.clientMessageId)) {
    return submissions.map((record) =>
      record.clientMessageId === input.clientMessageId
        ? { ...record, pendingAttempts: (record.pendingAttempts ?? 1) + 1 }
        : record,
    );
  }
  return [...submissions, { ...input, providerAcknowledged: false, rpcSettled: false }];
}

export function acceptMessageSubmission(
  submissions: readonly MessageSubmissionRecord[],
  clientMessageId: string,
): MessageSubmissionRecord[] {
  const index = submissions.findIndex(
    (submission) => submission.clientMessageId === clientMessageId,
  );
  if (index < 0) return submissions as MessageSubmissionRecord[];
  const submission = submissions[index];
  if (submission.providerAcknowledged || submission.existingTimelineRow) {
    return submissions.filter((_, submissionIndex) => submissionIndex !== index);
  }
  if (submission.rpcSettled) return submissions as MessageSubmissionRecord[];
  return submissions.map((item, submissionIndex) =>
    submissionIndex === index ? { ...item, rpcSettled: true } : item,
  );
}

export function observeMessageSubmissionCanonical(
  submissions: readonly MessageSubmissionRecord[],
  clientMessageIds: readonly string[],
): MessageSubmissionRecord[] {
  if (clientMessageIds.length === 0) return submissions as MessageSubmissionRecord[];
  const observed = new Set(clientMessageIds);
  let changed = false;
  const next = submissions.flatMap((submission): MessageSubmissionRecord[] => {
    if (
      submission.providerAcknowledged ||
      submission.existingTimelineRow ||
      !observed.has(submission.clientMessageId)
    ) {
      return [submission];
    }
    changed = true;
    return submission.rpcSettled ? [] : [{ ...submission, providerAcknowledged: true }];
  });
  return changed ? next : (submissions as MessageSubmissionRecord[]);
}

export function rejectMessageSubmission(
  submissions: readonly MessageSubmissionRecord[],
  clientMessageId: string,
): MessageSubmissionRejectionResult {
  const submission = submissions.find((item) => item.clientMessageId === clientMessageId);
  if (!submission) {
    return { outcome: "unknown", submissions: submissions as MessageSubmissionRecord[] };
  }
  if (
    !submission.rpcSettled &&
    !submission.providerAcknowledged &&
    (submission.pendingAttempts ?? 1) > 1
  ) {
    return {
      outcome: "unknown",
      submissions: submissions.map((record) =>
        record === submission
          ? { ...record, pendingAttempts: (record.pendingAttempts ?? 1) - 1 }
          : record,
      ),
    };
  }
  if (submission.rpcSettled && !submission.providerAcknowledged) {
    // A failed retry cannot revoke an earlier accepted RPC. Keep waiting for its echo.
    return { outcome: "accepted", submissions: submissions as MessageSubmissionRecord[] };
  }
  return {
    outcome: submission.providerAcknowledged ? "accepted" : "rejected",
    submissions: submissions.filter((item) => item.clientMessageId !== clientMessageId),
  };
}
