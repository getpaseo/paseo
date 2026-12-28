import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  parseAuthAttemptState,
  type AuthAttempt,
  type AuthSource,
} from "@getpaseo/protocol/authentication";

export type AuthenticationClient = Pick<DaemonClient, "subscribeConnectionStatus"> & {
  authentication: Pick<
    DaemonClient["authentication"],
    "observeSources" | "observeAttempt" | "start" | "input" | "cancel" | "disconnect" | "revoke"
  >;
};

export interface AuthenticationPorts {
  client: AuthenticationClient | null;
  attempts: {
    read(): Promise<{ id: string; submittedPrompt: string | null } | null>;
    reserveWrite(): (
      receipt: { id: string; submittedPrompt: string | null },
      options?: { clearPrompt?: string },
    ) => Promise<void>;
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
  return (
    !!attempt && ["starting", "waiting", "finishing"].includes(parseAuthAttemptState(attempt.state))
  );
}

function awaitsAnswer(attempt: AuthAttempt | null, promptId: string): boolean {
  return (
    !!attempt &&
    parseAuthAttemptState(attempt.state) === "waiting" &&
    attempt.prompt?.id === promptId
  );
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
  let clientEpoch = 0;
  let attemptRevision = 0;
  let sourceRevision = 0;
  let activeClient: AuthenticationClient | null = null;
  let sourcesObserved = false;
  let attemptObservedId: string | null = null;
  const listeners = new Set<() => void>();
  let releaseConnection = () => {};
  let releaseSources = () => {};
  let releaseAttempt = () => {};
  const publish = (patch: Partial<AuthenticationState>) => {
    if (closed) return;
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const notice = (message: string, kind: "error" | "success" | "info" = "error") =>
    publish({ notice: { kind, message } });
  const detachClient = () => {
    generation++;
    clientEpoch++;
    releaseAttempt();
    releaseAttempt = () => {};
    attemptObservedId = null;
    releaseSources();
    releaseSources = () => {};
    sourcesObserved = false;
    releaseConnection();
    releaseConnection = () => {};
    activeClient = null;
  };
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
  const observeAttempt = (id: string, options?: { preserveAttempt?: boolean }) => {
    const client = activeClient;
    if (closed || !client) return;
    releaseAttempt();
    const epoch = ++generation;
    const startAttemptRevision = attemptRevision;
    attemptObservedId = id;
    const preserve =
      options?.preserveAttempt === true && state.attemptId === id && state.attempt !== null;
    publish({
      attemptId: id,
      attempt: preserve ? state.attempt : null,
      recovering: !preserve,
      submittedPrompt: state.attemptId === id ? state.submittedPrompt : null,
    });
    const handleRecoveryFailure = () => {
      if (epoch !== generation || closed) return;
      attemptObservedId = null;
      publish({ attempt: null, recovering: false });
      notice(
        "Unable to recover this sign-in. The host may have restarted or its result expired. Check the account status before starting again.",
      );
    };
    let observation: ReturnType<AuthenticationClient["authentication"]["observeAttempt"]>;
    try {
      observation = client.authentication.observeAttempt(id);
    } catch {
      // The host may have stopped offering authentication since this view opened.
      releaseAttempt = () => {};
      attemptObservedId = null;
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
        if (epoch === generation && attemptRevision === startAttemptRevision) applyAttempt(attempt);
        return undefined;
      })
      .catch(handleRecoveryFailure);
  };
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
  const observeSources = (client: AuthenticationClient, epoch: number) => {
    if (closed || client !== activeClient || epoch !== clientEpoch) return;
    sourcesObserved = true;
    const startSourceRevision = sourceRevision;
    let sourceObservation: ReturnType<AuthenticationClient["authentication"]["observeSources"]>;
    try {
      sourceObservation = client.authentication.observeSources();
    } catch {
      // The host may have stopped offering authentication since this view opened.
      sourcesObserved = false;
      sourcesUnavailable();
      return;
    }
    const unsubscribe = sourceObservation.subscribe({
      snapshot: ({ sources }) => {
        if (epoch === clientEpoch) applySources(sources);
      },
      update: (message) => {
        if (epoch === clientEpoch && message.type === "authentication.sources.update")
          applySources(message.payload.sources);
      },
    });
    releaseSources = () => {
      unsubscribe();
      void sourceObservation.release().catch(() => {});
    };
    void sourceObservation.ready
      .then(({ sources }) => {
        if (epoch === clientEpoch && sourceRevision === startSourceRevision) applySources(sources);
        return undefined;
      })
      .catch(() => {
        if (epoch === clientEpoch) sourcesUnavailable();
      });
  };
  const shouldObserveAttempt = () =>
    state.attemptId !== null &&
    attemptObservedId !== state.attemptId &&
    (!state.attempt || isActiveAttempt(state.attempt) || state.attempt.state === "failed");
  const attachClient = (nextClient: AuthenticationClient | null) => {
    if (closed || nextClient === activeClient) return;
    const hadClient = activeClient !== null;
    detachClient();
    if (!nextClient) {
      publish({ online: false, pending: null });
      return;
    }
    activeClient = nextClient;
    const epoch = clientEpoch;
    if (hadClient && state.pending !== null) publish({ pending: null });
    releaseConnection = nextClient.subscribeConnectionStatus(({ status }) => {
      if (closed || epoch !== clientEpoch) return;
      const online = status === "connected";
      publish({ online });
      if (!online) return;
      if (!sourcesObserved) observeSources(nextClient, epoch);
      if (shouldObserveAttempt() && state.attemptId) {
        observeAttempt(state.attemptId, { preserveAttempt: true });
      }
    });
  };
  if (ports.client) attachClient(ports.client);
  void ports.attempts
    .read()
    .then((receipt) => {
      if (closed) return;
      if (receipt) {
        if (activeClient && state.online) {
          publish({ attemptId: receipt.id, submittedPrompt: receipt.submittedPrompt });
          observeAttempt(receipt.id);
        } else {
          publish({
            attemptId: receipt.id,
            submittedPrompt: receipt.submittedPrompt,
            recovering: false,
          });
        }
      } else publish({ recovering: false });
      return undefined;
    })
    .catch(() => {
      publish({ recovering: false });
      notice("Unable to restore sign-in history. Check account status before starting again.");
    });

  async function action(
    label: PendingLabel,
    operation: () => Promise<void>,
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
      await operation();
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
  const confirmAndDispatch = (
    operation: "disconnect" | "revoke",
    label: PendingLabel,
    success: string,
  ) => {
    const client = activeClient;
    if (isEnvOverrideStatus(state.source?.status) || !client) return Promise.resolve();
    const epoch = generation;
    return action(
      label,
      async () => {
        if (!(await ports.confirmMutation(operation))) throw new MutationDismissed();
        if (closed || epoch !== generation || activeClient !== client) {
          throw new MutationDismissed();
        }
        if (!state.online) throw new Error("Host offline");
        await client.authentication[operation](sourceId);
      },
      success,
    );
  };
  const canContinue = (epoch: number, promptId: string) =>
    !closed &&
    epoch === generation &&
    state.online &&
    state.pending !== PENDING.cancel &&
    awaitsAnswer(state.attempt, promptId);
  const canOperate = () => !closed && state.online && !state.pending;
  const canStart = () =>
    canOperate() &&
    state.source !== null &&
    !isEnvOverrideStatus(state.source.status) &&
    state.methodId !== null &&
    !state.recovering &&
    !isActiveAttempt(state.attempt);
  const canSubmit = (promptId: string) =>
    canOperate() && awaitsAnswer(state.attempt, promptId) && state.submittedPrompt !== promptId;
  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attachClient,
    selectMethod(methodId: string) {
      if (!state.pending && state.source?.methods.some((method) => method.id === methodId))
        publish({ methodId });
    },
    async start() {
      const client = activeClient;
      const methodId = state.methodId;
      if (!client || !methodId || !canStart()) return;
      let currentEpoch = generation;
      const save = ports.attempts.reserveWrite();
      publish({ pending: PENDING.start, notice: null });
      try {
        const { attempt } = await client.authentication.start(sourceId, methodId);
        if (closed) {
          // The request may complete after dismissal. Persist only its recovery identity.
          await save({ id: attempt.id, submittedPrompt: null });
          return;
        }
        if (currentEpoch !== generation || activeClient !== client) return;
        observeAttempt(attempt.id);
        currentEpoch = generation;
        applyAttempt(attempt);
        // A reply that already ended the attempt has nothing to recover; saving it would
        // re-create the receipt applyAttempt just retired.
        if (isRetirable(attempt)) return;
        try {
          await save({ id: attempt.id, submittedPrompt: null });
        } catch {
          if (!closed && currentEpoch === generation) {
            notice(
              "Sign-in started, but it could not be saved for returning later. Keep this view open.",
            );
          }
        }
      } catch (error) {
        if (!closed && currentEpoch === generation) {
          notice(
            hostGuidance(error) ??
              "Sign-in start was not confirmed. Check account status; retry uses the host's existing attempt if it is still running.",
          );
        }
      } finally {
        if (!closed && currentEpoch === generation && state.pending === PENDING.start)
          publish({ pending: null });
      }
    },
    async submit(promptId: string, value: string) {
      const client = activeClient;
      const attempt = state.attempt;
      if (!client || !attempt || !canSubmit(promptId)) return;
      const epoch = generation;
      const revision = attemptRevision;
      const save = ports.attempts.reserveWrite();
      publish({ pending: PENDING.submit, submittedPrompt: promptId, notice: null });
      try {
        await save({ id: attempt.id, submittedPrompt: promptId });
        if (!canContinue(epoch, promptId) || activeClient !== client) {
          // The answer never left this client, so clear both in-memory and persisted submitted
          // markers (only if no newer write superseded this reservation) so reopening can retry.
          if (!closed && state.attemptId === attempt.id && state.submittedPrompt === promptId) {
            publish({ submittedPrompt: null });
          }
          await save({ id: attempt.id, submittedPrompt: null }, { clearPrompt: promptId }).catch(
            () => {},
          );
          return;
        }
        const result = await client.authentication.input(attempt.id, promptId, value);
        if (epoch === generation && revision === attemptRevision) applyAttempt(result.attempt);
      } catch {
        if (!closed && epoch === generation && state.attempt?.prompt?.id === promptId)
          notice(
            "Answer delivery was not confirmed. It will not be sent again. Check sign-in status to see progress, or explicitly cancel before retrying sign-in.",
          );
      } finally {
        if (!closed && epoch === generation && state.pending === PENDING.submit)
          publish({ pending: null });
      }
    },
    async cancel() {
      const client = activeClient;
      if (closed || !client || !canCancelAttempt(state) || !state.attemptId) return;
      const id = state.attemptId;
      const epoch = generation;
      const revision = attemptRevision;
      publish({ pending: PENDING.cancel, notice: null });
      try {
        const result = await client.authentication.cancel(id);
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
        if (!closed && epoch === generation)
          notice(
            "Cancellation outcome is unknown. Check sign-in status; closing this view does not cancel sign-in.",
          );
      } finally {
        if (!closed && epoch === generation && state.pending === PENDING.cancel)
          publish({ pending: null });
      }
    },
    reobserve() {
      if (!closed && activeClient && state.online && state.attemptId && !state.pending)
        observeAttempt(state.attemptId);
    },
    disconnect() {
      return confirmAndDispatch(
        "disconnect",
        PENDING.disconnect,
        "Disconnected. Running sessions can retain credentials already issued to them.",
      );
    },
    revoke() {
      return confirmAndDispatch("revoke", PENDING.revoke, "Revoked and disconnected");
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
      detachClient();
      listeners.clear();
    },
  };
}
export type AuthenticationModel = ReturnType<typeof openAuthentication>;
