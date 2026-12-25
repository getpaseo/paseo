import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { isLoopbackEndpoint } from "@/hosts/connection-display";
import { keepsSavedPassword } from "@/hosts/saved-password";
import type { HostConnection } from "@/types/host-connection";

export const DAEMON_PASSWORD_MIN_CHARS = 8;
export const DAEMON_PASSWORD_MAX_BYTES = 72;

export type DaemonPasswordFormStep = "set" | "change" | "remove";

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
  step: DaemonPasswordFormStep;
  isLocalCredential: boolean;
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
  showCurrentPassword: boolean;
  showNewPassword: boolean;
  showConfirmPassword: boolean;
  submitting: boolean;
  fieldErrors: DaemonPasswordFormFieldErrors;
  submitError: string | null;
}

/** What the password form is open to do. Removing starts from `change`. */
export type DaemonPasswordMode = "set" | "change";

export interface DaemonPasswordFormSnapshot {
  mode: DaemonPasswordMode;
  isLocalCredential: boolean;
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
  enterRemoveStep(): void;
  backToChangeStep(): void;
  beginSubmit(): DaemonPasswordSubmitResult;
  finishSubmitSuccess(): void;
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
}): boolean {
  if (!input.localCredentialAuth) {
    return true;
  }
  return input.connections.some((connection) => !isLocalOnlyHostConnection(connection));
}

/** The password sheet's change: on the host, then in this device's saved copy. */
export async function changeDaemonPassword(input: {
  client: Pick<DaemonClient, "setDaemonPassword" | "getLastServerInfoMessage">;
  payload: { password: string | null; currentPassword?: string };
  connections: readonly HostConnection[];
  saveHostPassword(password: string): Promise<void>;
}) {
  const { client, payload, connections, saveHostPassword } = input;
  const result = await client.setDaemonPassword(payload);

  // Saving reconnects the host and retires `client`, so it comes last.
  const serverInfo = client.getLastServerInfoMessage();
  if (!keepsSavedPassword(serverInfo)) {
    // A copy saved by an earlier build is stale now, and another connection would still send it.
    await saveHostPassword("");
    return result;
  }
  const sync = shouldSyncHostProfilePassword({
    localCredentialAuth: serverInfo?.localCredentialAuth === true,
    connections,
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

export function openDaemonPasswordForm(
  snapshot: DaemonPasswordFormSnapshot,
): DaemonPasswordFormModel {
  const listeners = new Set<() => void>();
  let state: DaemonPasswordFormState = {
    step: snapshot.mode,
    isLocalCredential: snapshot.isLocalCredential,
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

    enterRemoveStep() {
      if (state.step !== "change" || state.submitting) return;
      publish({
        ...state,
        step: "remove",
        fieldErrors: { ...EMPTY_FIELD_ERRORS },
        submitError: null,
      });
    },

    backToChangeStep() {
      if (state.step !== "remove" || state.submitting) return;
      publish({
        ...state,
        step: "change",
        fieldErrors: { ...EMPTY_FIELD_ERRORS },
        submitError: null,
      });
    },

    beginSubmit() {
      if (state.submitting) {
        return { valid: false };
      }

      const fieldErrors: DaemonPasswordFormFieldErrors = { ...EMPTY_FIELD_ERRORS };
      const removing = state.step === "remove";
      const needsCurrentPassword =
        (state.step === "change" || removing) && !state.isLocalCredential;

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

    finishSubmitSuccess() {
      publish({
        ...state,
        submitting: false,
        fieldErrors: { ...EMPTY_FIELD_ERRORS },
        submitError: null,
      });
    },

    finishSubmitError(error) {
      const fieldErrors: DaemonPasswordFormFieldErrors = { ...EMPTY_FIELD_ERRORS };
      let submitError: string | null = null;
      if (error.code === "incorrect_password") {
        fieldErrors.currentPassword = "incorrect_password";
      } else if (error.code === "current_password_required") {
        fieldErrors.currentPassword = "current_password_required";
      } else if (error.code === "invalid_password") {
        fieldErrors.newPassword = "invalid_password";
      } else {
        submitError = error.message;
      }
      publish({
        ...state,
        submitting: false,
        fieldErrors,
        submitError,
      });
    },
  };
}
