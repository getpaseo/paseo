import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AuthAttempt, AuthSource } from "@getpaseo/protocol/authentication";

export interface AuthenticationPorts {
  client:
    | (Pick<DaemonClient, "subscribeConnectionStatus"> & {
        authentication: Pick<
          DaemonClient["authentication"],
          | "observeSources"
          | "observeAttempt"
          | "start"
          | "input"
          | "cancel"
          | "disconnect"
          | "revoke"
        >;
      })
    | null;
  attempts: {
    read(): Promise<{ id: string; submittedPrompt: string | null } | null>;
    reserveWrite(): (receipt: { id: string; submittedPrompt: string | null }) => Promise<void>;
    retire(id: string): Promise<void>;
  };
  confirmMutation(operation: "disconnect" | "revoke"): Promise<boolean>;
  openUrl(url: string): Promise<void>;
  copy(value: string): Promise<boolean>;
}
/** The label the view shows while a command runs. Behavior below keys off these constants, never off literals. */
const PENDING = {
  start: "Starting sign-in",
  submit: "Submitting answer",
  cancel: "Cancelling sign-in",
  disconnect: "Disconnect",
  revoke: "Revoke",
  openLink: "Open link",
  copy: "Copy",
} as const;
type PendingLabel = (typeof PENDING)[keyof typeof PENDING];
/** Commands launched from the current step: a newer step makes their outcome stale. */
const STEP_COMMANDS: ReadonlySet<PendingLabel> = new Set([PENDING.openLink, PENDING.copy]);
/** Commands that neither block cancel nor outlive the step or prompt they were issued for. */
const STEP_BOUND_COMMANDS: ReadonlySet<PendingLabel> = new Set([PENDING.submit, ...STEP_COMMANDS]);

export interface AuthenticationState {
  online: boolean;
  source: AuthSource | null;
  sourcesLoaded: boolean;
  attempt: AuthAttempt | null;
  attemptId: string | null;
  recovering: boolean;
  methodId: string | null;
  pending: PendingLabel | null;
  notice: { kind: "error" | "success" | "info"; message: string } | null;
  submittedPrompt: string | null;
}
export function isActiveAttempt(attempt: AuthAttempt | null): boolean {
  return !!attempt && ["starting", "waiting", "finishing"].includes(attempt.state);
}

function isRetirable(attempt: AuthAttempt): boolean {
  return attempt.state === "succeeded" || attempt.state === "cancelled";
}

export function isEnvOverrideStatus(status: AuthSource["status"] | undefined): boolean {
  return status?.status === "connected" && status.via === "env_override";
}

export function canCancelAttempt(state: AuthenticationState): boolean {
  return (
    state.online &&
    state.attemptId !== null &&
    (!state.pending || STEP_BOUND_COMMANDS.has(state.pending))
  );
}

class MutationDismissed extends Error {}
/** Host-owned rejections that tell the user what to do next, keyed by the daemon's message prefix. */
const HOST_GUIDANCE: ReadonlyArray<{ prefix: string; guidance: string }> = [
  {
    prefix: "Request failed: Authentication is finishing",
    guidance:
      "The host is still finishing the previous save. Wait, then retry. Your current sign-in is retained.",
  },
  {
    prefix: "Request failed: Authentication was revoked, but the local login",
    guidance:
      "Access was revoked, but the saved login could not be cleared. Choose Disconnect to finish; do not revoke again.",
  },
];
function hostGuidance(error: unknown): string | null {
  // Only these host-owned rejections are classified. Plugin and transport exceptions
  // remain generic; their messages can contain credential or request material.
  if (!(error instanceof Error) || error.name !== "DaemonRpcError") return null;
  return HOST_GUIDANCE.find(({ prefix }) => error.message.startsWith(prefix))?.guidance ?? null;
}

/** A view owns observations, never the daemon attempt. No challenge or answer is stored. */
export function openAuthentication(
  sourceId: string,
  credentialType: string | undefined,
  ports: AuthenticationPorts,
) {
  let state: AuthenticationState = {
    online: false,
    source: null,
    sourcesLoaded: false,
    attempt: null,
    attemptId: null,
    recovering: true,
    methodId: null,
    pending: null,
    notice: null,
    submittedPrompt: null,
  };
  let closed = false;
  let generation = 0;
  let attemptRevision = 0;
  let activeClient: AuthenticationPorts["client"] = null;
  const listeners = new Set<() => void>();
  const cleanups: Array<() => void> = [];
  let releaseSources = () => {};
  let releaseConnection = () => {};
  let releaseAttempt = () => {};
  const publish = (patch: Partial<AuthenticationState>) => {
    if (closed) return;
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const notice = (message: string, kind: "error" | "success" | "info" = "error") =>
    publish({ notice: { kind, message } });
  const applyAttempt = (attempt: AuthAttempt) => {
    if (attempt.id !== state.attemptId || attempt.sourceId !== sourceId) return;
    attemptRevision++;
    // A failed attempt keeps its receipt: a timed-out save is reported as failed while its
    // writer still runs, and reopening settings must still find the attempt to show that.
    if (isRetirable(attempt)) void ports.attempts.retire(attempt.id).catch(() => {});
    const promptChanged = state.attempt?.prompt?.id !== attempt.prompt?.id;
    const settled = !isActiveAttempt(attempt) || promptChanged;
    const pending =
      settled && state.pending && STEP_BOUND_COMMANDS.has(state.pending) ? null : state.pending;
    const methodId =
      state.methodId ??
      (state.source?.methods.some((method) => method.id === attempt.methodId)
        ? attempt.methodId
        : null);
    publish({ attempt, recovering: false, pending, methodId });
  };
  const observeAttempt = (id: string) => {
    releaseAttempt();
    const epoch = ++generation;
    const client = activeClient;
    if (!client) {
      publish({
        attemptId: id,
        recovering: false,
        submittedPrompt: state.attemptId === id ? state.submittedPrompt : null,
      });
      return;
    }
    publish({
      attemptId: id,
      attempt: state.attemptId === id ? state.attempt : null,
      recovering: state.attemptId !== id || state.attempt === null,
      submittedPrompt: state.attemptId === id ? state.submittedPrompt : null,
    });
    const handleRecoveryFailure = () => {
      if (epoch !== generation || closed) return;
      publish({ attempt: null, recovering: false });
      notice(
        "Unable to recover this sign-in. The host may have restarted or its result expired. Check the account status before starting again.",
      );
    };
    let observation: ReturnType<
      NonNullable<AuthenticationPorts["client"]>["authentication"]["observeAttempt"]
    >;
    try {
      observation = client.authentication.observeAttempt(id);
    } catch {
      // The host may have stopped offering authentication since this view opened.
      releaseAttempt = () => {};
      handleRecoveryFailure();
      return;
    }
    const unsubscribe = observation.subscribe({
      snapshot: ({ attempt }) => {
        if (epoch === generation) applyAttempt(attempt);
      },
      update: (message) => {
        if (epoch === generation && message.type === "authentication.attempt.update")
          applyAttempt(message.payload.attempt);
      },
      error: handleRecoveryFailure,
    });
    releaseAttempt = () => {
      unsubscribe();
      void observation.release().catch(() => {});
    };
    void observation.ready
      .then(({ attempt }) => {
        if (epoch === generation && !state.attempt) applyAttempt(attempt);
        return undefined;
      })
      .catch(handleRecoveryFailure);
  };
  let sourceRevision = 0;
  const applySources = (items: AuthSource[]) => {
    sourceRevision++;
    const source =
      items.find(
        (item) =>
          item.id === sourceId &&
          (credentialType === undefined || item.credentialType === credentialType),
      ) ?? null;
    let methodId = state.methodId ?? state.attempt?.methodId ?? null;
    if (!source?.methods.some((method) => method.id === methodId)) {
      methodId = null;
      if (source?.methods.length === 1) methodId = source.methods[0].id;
    }
    publish({ source, sourcesLoaded: true, methodId });
  };
  const sourcesUnavailable = () =>
    notice("Unable to check the account. Reopen provider settings to retry.");
  const observeSources = (client: NonNullable<AuthenticationPorts["client"]>) => {
    releaseSources();
    const startRevision = sourceRevision;
    let sourceObservation: ReturnType<
      NonNullable<AuthenticationPorts["client"]>["authentication"]["observeSources"]
    >;
    try {
      sourceObservation = client.authentication.observeSources();
    } catch {
      // The host may have stopped offering authentication since this view opened.
      releaseSources = () => {};
      sourcesUnavailable();
      return;
    }
    const unsubscribe = sourceObservation.subscribe({
      snapshot: ({ sources }) => applySources(sources),
      update: (message) => {
        if (message.type === "authentication.sources.update") applySources(message.payload.sources);
      },
    });
    releaseSources = () => {
      unsubscribe();
      void sourceObservation.release().catch(() => {});
    };
    void sourceObservation.ready
      .then(({ sources }) => {
        if (activeClient === client && sourceRevision === startRevision) applySources(sources);
        return undefined;
      })
      .catch(sourcesUnavailable);
  };
  const attachClient = (nextClient: AuthenticationPorts["client"]) => {
    if (closed || nextClient === activeClient) return;
    releaseSources();
    releaseSources = () => {};
    releaseConnection();
    releaseConnection = () => {};
    releaseAttempt();
    releaseAttempt = () => {};
    generation++;
    activeClient = nextClient;
    if (!nextClient) {
      publish({ online: false, pending: null });
      return;
    }
    publish({ pending: null });
    observeSources(nextClient);
    releaseConnection = nextClient.subscribeConnectionStatus(({ status }) =>
      publish({ online: status === "connected" }),
    );
    if (state.attemptId) observeAttempt(state.attemptId);
  };
  attachClient(ports.client);
  void ports.attempts
    .read()
    .then((receipt) => {
      if (closed) return;
      if (receipt) {
        publish({ attemptId: receipt.id, submittedPrompt: receipt.submittedPrompt });
        observeAttempt(receipt.id);
      } else publish({ recovering: false });
      return undefined;
    })
    .catch(() => {
      publish({ recovering: false });
      notice("Unable to restore sign-in history. Check account status before starting again.");
    });

  async function action(
    label: PendingLabel,
    operation: (stillCurrent: () => boolean) => Promise<void>,
    success?: string,
    failure?: string,
  ) {
    if (closed || !state.online || state.pending) return;
    const epoch = generation;
    const revision = attemptRevision;
    const tracksStep = STEP_COMMANDS.has(label);
    const stillCurrent = () =>
      !closed && epoch === generation && (!tracksStep || revision === attemptRevision);
    publish({ pending: label, notice: null });
    try {
      await operation(stillCurrent);
      if (stillCurrent() && success) notice(success, "success");
    } catch (error) {
      if (error instanceof MutationDismissed) return;
      if (stillCurrent())
        notice(
          hostGuidance(error) ??
            failure ??
            `Unable to ${label.toLowerCase()}. Check the host connection and try again.`,
        );
    } finally {
      if (!closed && epoch === generation && state.pending === label) publish({ pending: null });
    }
  }
  function confirmAndDispatch(
    label: PendingLabel,
    kind: "disconnect" | "revoke",
    run: (client: NonNullable<AuthenticationPorts["client"]>) => Promise<unknown>,
    success: string,
  ) {
    if (isEnvOverrideStatus(state.source?.status)) return Promise.resolve();
    const client = activeClient;
    if (!client) return Promise.resolve();
    return action(
      label,
      async (stillCurrent) => {
        const confirmed = await ports.confirmMutation(kind);
        if (!confirmed || !stillCurrent() || !state.online || activeClient !== client) {
          throw new MutationDismissed();
        }
        await run(client);
      },
      success,
    );
  }
  const canContinue = (epoch: number, promptId: string) =>
    !closed &&
    epoch === generation &&
    state.online &&
    state.pending !== PENDING.cancel &&
    state.attempt?.state === "waiting" &&
    state.attempt.prompt?.id === promptId;
  const canOperate = () => !closed && state.online && !state.pending;
  const promptIsCurrent = (id: string) =>
    state.attempt?.state === "waiting" && state.attempt.prompt?.id === id;
  return {
    getState: () => state,
    attachClient,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    selectMethod(methodId: string) {
      if (!state.pending && state.source?.methods.some((method) => method.id === methodId))
        publish({ methodId });
    },
    async start() {
      if (
        closed ||
        !activeClient ||
        !state.online ||
        !state.source ||
        isEnvOverrideStatus(state.source.status) ||
        !state.methodId ||
        state.pending ||
        state.recovering ||
        isActiveAttempt(state.attempt)
      )
        return;
      const save = ports.attempts.reserveWrite();
      publish({ pending: PENDING.start, notice: null });
      try {
        const { attempt } = await activeClient.authentication.start(sourceId, state.methodId);
        if (closed) {
          // The request may complete after dismissal. Persist only its recovery identity.
          await save({ id: attempt.id, submittedPrompt: null });
          return;
        }
        observeAttempt(attempt.id);
        applyAttempt(attempt);
        // A reply that already ended the attempt has nothing to recover; saving it would
        // re-create the receipt applyAttempt just retired.
        if (isRetirable(attempt)) return;
        try {
          await save({ id: attempt.id, submittedPrompt: null });
        } catch {
          notice(
            "Sign-in started, but it could not be saved for returning later. Keep this view open.",
          );
        }
      } catch (error) {
        notice(
          hostGuidance(error) ??
            "Sign-in start was not confirmed. Check account status; retry uses the host's existing attempt if it is still running.",
        );
      } finally {
        if (state.pending === PENDING.start) publish({ pending: null });
      }
    },
    async submit(promptId: string, value: string) {
      const attempt = state.attempt;
      if (
        !canOperate() ||
        !attempt ||
        !promptIsCurrent(promptId) ||
        state.submittedPrompt === promptId
      )
        return;
      const epoch = generation;
      const revision = attemptRevision;
      const save = ports.attempts.reserveWrite();
      publish({ pending: PENDING.submit, submittedPrompt: promptId, notice: null });
      try {
        await save({ id: attempt.id, submittedPrompt: promptId });
        if (!canContinue(epoch, promptId)) {
          // The answer never left this client, so the user may still give it.
          if (state.submittedPrompt === promptId) publish({ submittedPrompt: null });
          return;
        }
        const result = await activeClient!.authentication.input(attempt.id, promptId, value);
        if (epoch === generation && revision === attemptRevision) applyAttempt(result.attempt);
      } catch {
        if (epoch === generation && state.attempt?.prompt?.id === promptId)
          notice(
            "Answer delivery was not confirmed. It will not be sent again. Check sign-in status to see progress, or explicitly cancel before retrying sign-in.",
          );
      } finally {
        if (epoch === generation && state.pending === PENDING.submit) publish({ pending: null });
      }
    },
    async cancel() {
      if (closed || !activeClient || !canCancelAttempt(state) || !state.attemptId) return;
      const id = state.attemptId;
      const epoch = generation;
      const revision = attemptRevision;
      publish({ pending: PENDING.cancel, notice: null });
      try {
        const result = await activeClient.authentication.cancel(id);
        if (epoch !== generation || closed) return;
        if (revision === attemptRevision) applyAttempt(result.attempt);
        const messages = {
          too_late:
            "Cancellation was too late. The host still owns the save. Check account status and retry account changes explicitly later.",
          cancelled: "Sign-in cancelled",
          terminal: "Sign-in already ended",
        };
        notice(messages[result.outcome], "info");
      } catch {
        if (epoch === generation)
          notice(
            "Cancellation outcome is unknown. Check sign-in status; closing this view does not cancel sign-in.",
          );
      } finally {
        if (epoch === generation) publish({ pending: null });
      }
    },
    reobserve() {
      if (!closed && state.online && state.attemptId && !state.pending)
        observeAttempt(state.attemptId);
    },
    disconnect() {
      return confirmAndDispatch(
        PENDING.disconnect,
        "disconnect",
        (client) => client.authentication.disconnect(sourceId),
        "Disconnected. Running sessions can retain credentials already issued to them.",
      );
    },
    revoke() {
      return confirmAndDispatch(
        PENDING.revoke,
        "revoke",
        (client) => client.authentication.revoke(sourceId),
        "Revoked and disconnected",
      );
    },
    openUrl(url: string) {
      return action(
        PENDING.openLink,
        () => ports.openUrl(url),
        "Opened in your browser. Return here to follow sign-in progress.",
        "Unable to open link. Copy the displayed URL into your browser, or check whether opening links is blocked and retry.",
      );
    },
    copy(value: string) {
      return action(
        PENDING.copy,
        async () => {
          if (!(await ports.copy(value))) throw new Error("Copy failed");
        },
        "Copied",
        "Unable to copy. Check clipboard access, or select and copy the displayed value manually.",
      );
    },
    close() {
      closed = true;
      generation++;
      releaseSources();
      releaseConnection();
      releaseAttempt();
      for (const cleanup of cleanups) cleanup();
      listeners.clear();
    },
  };
}
export type AuthenticationModel = ReturnType<typeof openAuthentication>;
