import { DaemonRpcError } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { isLoopbackEndpoint } from "@/hosts/connection-display";
import type { HostConnection } from "@/types/host-connection";
import { isDaemonConnectionLostError } from "@/utils/daemon-connection-error";
import {
  describePasswordChange,
  type PasswordChange,
  type PasswordChangeEffects,
  type PasswordHost,
} from "./host-password-effects";

export const DAEMON_PASSWORD_MIN_CHARS = 8;
export const DAEMON_PASSWORD_MAX_BYTES = 72;

export type DaemonPasswordFieldErrorCode =
  | "current_password_required"
  | "incorrect_password"
  | "too_short"
  | "too_long"
  | "mismatch"
  | "invalid_password";

export interface DaemonPasswordFormFieldErrors {
  currentPassword: DaemonPasswordFieldErrorCode | null;
  newPassword: DaemonPasswordFieldErrorCode | null;
  confirmPassword: DaemonPasswordFieldErrorCode | null;
}

export interface DaemonPasswordFormState {
  step: PasswordChange;
  /** What this step does on the host. Stays as it was submitted until the host answers. */
  effects: PasswordChangeEffects;
  needsCurrentPassword: boolean;
  /** Where removing the password is confirmed. */
  removalConfirmedIn: "sheet" | "dialog";
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
  showCurrentPassword: boolean;
  showNewPassword: boolean;
  showConfirmPassword: boolean;
  submitting: boolean;
  /** False while submitting, or on removal when a host with accounts has not confirmed its current policy. */
  canSubmit: boolean;
  fieldErrors: DaemonPasswordFormFieldErrors;
  submitError: string | null;
}

/** What the password form is open to do. Removing starts from `change`. */
export type DaemonPasswordMode = "set" | "change";

export interface DaemonPasswordFormSnapshot {
  mode: DaemonPasswordMode;
  host: PasswordHost;
}

export type DaemonPasswordSubmitResult =
  | { valid: false }
  | { valid: true; payload: { password: string | null; currentPassword?: string } };

export interface DaemonPasswordFormModel {
  getState(): DaemonPasswordFormState;
  subscribe(listener: () => void): () => void;
  setCurrentPassword(value: string): void;
  setNewPassword(value: string): void;
  setConfirmPassword(value: string): void;
  toggleShowCurrentPassword(): void;
  toggleShowNewPassword(): void;
  toggleShowConfirmPassword(): void;
  /** The host changed. A form that is waiting for its answer keeps saying what was submitted. */
  applyHost(host: PasswordHost): void;
  enterRemoveStep(): void;
  backToChangeStep(): void;
  /** Ends with `finishSubmitError`. After a success the form stays as submitted until it closes. */
  beginSubmit(): DaemonPasswordSubmitResult;
  finishSubmitError(error: { code?: string; message: string }): void;
}

const textEncoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function isLocalOnlyHostConnection(connection: HostConnection): boolean {
  if (connection.type === "directSocket" || connection.type === "directPipe") {
    return true;
  }
  if (connection.type === "directTcp") {
    return isLoopbackEndpoint(connection.endpoint);
  }
  return false;
}

export function shouldSyncHostProfilePassword(input: {
  localCredentialAuth: boolean;
  connections: readonly HostConnection[];
  savedPassword?: string;
}): boolean {
  // A copy saved on this device, say over a route since removed, must not outlive the password.
  if (!input.localCredentialAuth || input.savedPassword) {
    return true;
  }
  return input.connections.some((connection) => !isLocalOnlyHostConnection(connection));
}

export function classifyPasswordSubmitError(
  error: unknown,
  messages: { connectionLost: string; fallback: string },
): { code?: string; message: string } {
  if (isDaemonConnectionLostError(error)) {
    return { message: messages.connectionLost };
  }
  if (error instanceof DaemonRpcError) {
    return { code: error.code, message: error.userMessage || error.message };
  }
  if (error instanceof Error) {
    return { message: error.message || messages.fallback };
  }
  return { message: messages.fallback };
}

/** The password sheet's change: on the host, then in this device's saved copy. */
export async function changeDaemonPassword(input: {
  client: Pick<DaemonClient, "setDaemonPassword" | "getLastServerInfoMessage">;
  payload: { password: string | null; currentPassword?: string };
  connections: readonly HostConnection[];
  savedPassword?: string;
  saveHostPassword(password: string): Promise<void>;
}) {
  const { client, payload, connections, savedPassword, saveHostPassword } = input;
  const result = await client.setDaemonPassword(payload);

  // Saving reconnects the host and retires `client`, so it comes last.
  const serverInfo = client.getLastServerInfoMessage();
  const sync = shouldSyncHostProfilePassword({
    localCredentialAuth: serverInfo?.localCredentialAuth === true,
    connections,
    savedPassword,
  });
  if (sync) {
    await saveHostPassword(payload.password ?? "");
  }
  return result;
}

const EMPTY_FIELD_ERRORS: DaemonPasswordFormFieldErrors = {
  currentPassword: null,
  newPassword: null,
  confirmPassword: null,
};

type StepOnHost = Pick<
  DaemonPasswordFormState,
  "step" | "effects" | "needsCurrentPassword" | "removalConfirmedIn" | "canSubmit"
>;

function canSubmitStep(step: PasswordChange, host: PasswordHost): boolean {
  if (step === "remove" && host.accounts !== null) {
    return host.accounts.policy !== null && host.accounts.policyCurrent;
  }
  return true;
}

function stepOnHost(step: PasswordChange, host: PasswordHost): StepOnHost {
  return {
    step,
    effects: describePasswordChange(step, host),
    needsCurrentPassword: step !== "set" && !host.isLocalCredential,
    // A host without accounts has no sign-in status to show there, so it keeps the dialog.
    removalConfirmedIn: host.isLocalCredential && host.accounts === null ? "dialog" : "sheet",
    canSubmit: canSubmitStep(step, host),
  };
}

export function openDaemonPasswordForm(
  snapshot: DaemonPasswordFormSnapshot,
): DaemonPasswordFormModel {
  const listeners = new Set<() => void>();
  let host = snapshot.host;
  let state: DaemonPasswordFormState = {
    ...stepOnHost(snapshot.mode, host),
    currentPassword: "",
    newPassword: "",
    confirmPassword: "",
    showCurrentPassword: false,
    showNewPassword: false,
    showConfirmPassword: false,
    submitting: false,
    fieldErrors: { ...EMPTY_FIELD_ERRORS },
    submitError: null,
  };

  const publish = (next: DaemonPasswordFormState) => {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    setCurrentPassword(value) {
      publish({
        ...state,
        currentPassword: value,
        fieldErrors: { ...state.fieldErrors, currentPassword: null },
        submitError: null,
      });
    },

    setNewPassword(value) {
      publish({
        ...state,
        newPassword: value,
        fieldErrors: { ...state.fieldErrors, newPassword: null, confirmPassword: null },
        submitError: null,
      });
    },

    setConfirmPassword(value) {
      publish({
        ...state,
        confirmPassword: value,
        fieldErrors: { ...state.fieldErrors, confirmPassword: null },
        submitError: null,
      });
    },

    toggleShowCurrentPassword() {
      publish({ ...state, showCurrentPassword: !state.showCurrentPassword });
    },

    toggleShowNewPassword() {
      publish({ ...state, showNewPassword: !state.showNewPassword });
    },

    toggleShowConfirmPassword() {
      publish({ ...state, showConfirmPassword: !state.showConfirmPassword });
    },

    applyHost(next) {
      if (next === host) return;
      host = next;
      if (state.submitting) return;
      publish({ ...state, ...stepOnHost(state.step, host) });
    },

    enterRemoveStep() {
      if (state.step !== "change" || state.submitting) return;
      publish({
        ...state,
        ...stepOnHost("remove", host),
        fieldErrors: { ...EMPTY_FIELD_ERRORS },
        submitError: null,
      });
    },

    backToChangeStep() {
      if (state.step !== "remove" || state.submitting) return;
      publish({
        ...state,
        ...stepOnHost("change", host),
        fieldErrors: { ...EMPTY_FIELD_ERRORS },
        submitError: null,
      });
    },

    beginSubmit() {
      if (state.submitting || !state.canSubmit) {
        return { valid: false };
      }

      const fieldErrors: DaemonPasswordFormFieldErrors = { ...EMPTY_FIELD_ERRORS };
      const removing = state.step === "remove";
      const { needsCurrentPassword } = state;

      if (needsCurrentPassword && state.currentPassword.length === 0) {
        fieldErrors.currentPassword = "current_password_required";
      }

      if (!removing) {
        if (state.newPassword.length < DAEMON_PASSWORD_MIN_CHARS) {
          fieldErrors.newPassword = "too_short";
        } else if (utf8ByteLength(state.newPassword) > DAEMON_PASSWORD_MAX_BYTES) {
          fieldErrors.newPassword = "too_long";
        } else if (state.confirmPassword !== state.newPassword) {
          fieldErrors.confirmPassword = "mismatch";
        }
      }

      if (
        fieldErrors.currentPassword !== null ||
        fieldErrors.newPassword !== null ||
        fieldErrors.confirmPassword !== null
      ) {
        publish({
          ...state,
          fieldErrors,
          submitError: null,
        });
        return { valid: false };
      }

      publish({
        ...state,
        submitting: true,
        canSubmit: false,
        fieldErrors: { ...EMPTY_FIELD_ERRORS },
        submitError: null,
      });

      return {
        valid: true,
        payload: {
          password: removing ? null : state.newPassword,
          ...(needsCurrentPassword ? { currentPassword: state.currentPassword } : {}),
        },
      };
    },

    finishSubmitError(error) {
      const nextStep = stepOnHost(state.step, host);
      const fieldErrors: DaemonPasswordFormFieldErrors = { ...EMPTY_FIELD_ERRORS };
      let submitError: string | null = null;
      if (
        (error.code === "incorrect_password" || error.code === "current_password_required") &&
        nextStep.needsCurrentPassword
      ) {
        fieldErrors.currentPassword = error.code;
      } else if (error.code === "invalid_password" && state.step !== "remove") {
        fieldErrors.newPassword = "invalid_password";
      } else {
        submitError = error.message;
      }
      publish({
        ...state,
        ...nextStep,
        submitting: false,
        fieldErrors,
        submitError,
      });
    },
  };
}
