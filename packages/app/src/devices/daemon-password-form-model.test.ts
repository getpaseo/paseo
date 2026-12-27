import { describe, expect, test } from "vitest";
import { DaemonRpcError } from "@getpaseo/client";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import {
  changeDaemonPassword,
  classifyPasswordSubmitError,
  DAEMON_PASSWORD_MAX_BYTES,
  DAEMON_PASSWORD_MIN_CHARS,
  openDaemonPasswordForm,
  shouldSyncHostProfilePassword,
} from "./daemon-password-form-model";
import type { PasswordHost } from "./host-password-effects";

const REMOTE: PasswordHost = {
  isLocalCredential: false,
  clients: { status: "ready", sessions: [] },
  accounts: null,
};
const ON_HOST_MACHINE: PasswordHost = { ...REMOTE, isLocalCredential: true };

describe("daemon password form model", () => {
  test("set mode validates min 8 chars, max 72 UTF-8 bytes, and confirmation match", () => {
    const form = openDaemonPasswordForm({
      mode: "set",
      host: REMOTE,
    });
    expect(form.getState()).toMatchObject({
      step: "set",
      needsCurrentPassword: false,
      submitting: false,
    });

    // 7 chars fails min length.
    form.setNewPassword("1234567");
    form.setConfirmPassword("1234567");
    expect(form.beginSubmit()).toEqual({ valid: false });
    expect(form.getState().fieldErrors.newPassword).toBe("too_short");

    // 8 chars with mismatch fails confirm.
    form.setNewPassword("12345678");
    form.setConfirmPassword("87654321");
    expect(form.beginSubmit()).toEqual({ valid: false });
    expect(form.getState().fieldErrors.newPassword).toBeNull();
    expect(form.getState().fieldErrors.confirmPassword).toBe("mismatch");

    // 73 UTF-8 bytes fails (including multibyte UTF-8 under 72 chars).
    const over72Bytes = "🔐".repeat(19); // 76 UTF-8 bytes
    expect(over72Bytes.length).toBeLessThan(DAEMON_PASSWORD_MAX_BYTES);
    form.setNewPassword(over72Bytes);
    form.setConfirmPassword(over72Bytes);
    expect(form.beginSubmit()).toEqual({ valid: false });
    expect(form.getState().fieldErrors.newPassword).toBe("too_long");

    // Exact 72 UTF-8 bytes succeeds.
    const exact72 = "a".repeat(DAEMON_PASSWORD_MAX_BYTES);
    form.setNewPassword(exact72);
    form.setConfirmPassword(exact72);
    expect(form.beginSubmit()).toEqual({
      valid: true,
      payload: { password: exact72 },
    });
    expect(form.getState().submitting).toBe(true);
    form.finishSubmitError({ message: "Network timeout" });

    // Exact 8 chars succeeds.
    const exact8 = "a".repeat(DAEMON_PASSWORD_MIN_CHARS);
    form.setNewPassword(exact8);
    form.setConfirmPassword(exact8);
    expect(form.beginSubmit()).toEqual({
      valid: true,
      payload: { password: exact8 },
    });
  });

  test("change mode requires current password on remote sessions and maps server incorrect_password to field error", () => {
    const form = openDaemonPasswordForm({
      mode: "change",
      host: REMOTE,
    });

    form.setNewPassword("new-secret-123");
    form.setConfirmPassword("new-secret-123");
    expect(form.beginSubmit()).toEqual({ valid: false });
    expect(form.getState().fieldErrors.currentPassword).toBe("current_password_required");

    form.setCurrentPassword("wrong-current");
    expect(form.beginSubmit()).toEqual({
      valid: true,
      payload: { password: "new-secret-123", currentPassword: "wrong-current" },
    });

    form.finishSubmitError({
      code: "incorrect_password",
      message: "Current password is incorrect",
    });
    expect(form.getState().submitting).toBe(false);
    expect(form.getState().fieldErrors.currentPassword).toBe("incorrect_password");
    expect(form.getState().submitError).toBeNull();
    // Preserves inputs so the user does not retype.
    expect(form.getState().newPassword).toBe("new-secret-123");
    expect(form.getState().confirmPassword).toBe("new-secret-123");

    // Network/generic error goes to submitError.
    form.finishSubmitError({ message: "Network timeout" });
    expect(form.getState().submitError).toBe("Network timeout");
  });

  test("change mode omits currentPassword on local-credential sessions", () => {
    const form = openDaemonPasswordForm({
      mode: "change",
      host: ON_HOST_MACHINE,
    });

    form.setNewPassword("recovered-secret");
    form.setConfirmPassword("recovered-secret");
    expect(form.beginSubmit()).toEqual({
      valid: true,
      payload: { password: "recovered-secret" },
    });
  });

  test("remote remove step seeds currentPassword from change step and submits password=null", () => {
    const form = openDaemonPasswordForm({
      mode: "change",
      host: REMOTE,
    });
    form.setCurrentPassword("my-current-pw");
    form.enterRemoveStep();
    expect(form.getState().step).toBe("remove");
    expect(form.getState().currentPassword).toBe("my-current-pw");

    expect(form.beginSubmit()).toEqual({
      valid: true,
      payload: { password: null, currentPassword: "my-current-pw" },
    });

    form.finishSubmitError({
      code: "incorrect_password",
      message: "Current password is incorrect",
    });
    expect(form.getState().fieldErrors.currentPassword).toBe("incorrect_password");

    form.backToChangeStep();
    expect(form.getState().step).toBe("change");
  });

  test("says what the submitted change does until the host answers, whatever the host sends meanwhile", () => {
    const relayOpen: PasswordHost = {
      ...REMOTE,
      accounts: {
        independentHostPassword: false,
        policy: { mode: "open", relayRequiresAuth: false },
        policyCurrent: true,
        accountLabel: "Mo",
        currentCredentialId: null,
      },
    };
    const relayClosed: PasswordHost = {
      ...relayOpen,
      accounts: {
        independentHostPassword: false,
        policy: { mode: "protected", relayRequiresAuth: true },
        policyCurrent: true,
        accountLabel: "Mo",
        currentCredentialId: "cred",
      },
    };
    const form = openDaemonPasswordForm({ mode: "set", host: REMOTE });
    form.applyHost(relayOpen);
    expect(form.getState().effects.warning).toBe("relay_stays_invite_only");

    form.setNewPassword("new-secret-123");
    form.setConfirmPassword("new-secret-123");
    expect(form.beginSubmit().valid).toBe(true);
    form.applyHost(relayClosed);
    expect(form.getState()).toMatchObject({
      submitting: true,
      effects: { warning: "relay_stays_invite_only" },
    });

    form.finishSubmitError({ message: "Network timeout" });
    expect(form.getState()).toMatchObject({ submitting: false, effects: { warning: null } });
  });

  test("shouldSyncHostProfilePassword skips persisting password on local-only profiles when using localCredentialAuth", () => {
    expect(
      shouldSyncHostProfilePassword({
        localCredentialAuth: true,
        connections: [
          { id: "socket:/tmp/paseo.sock", type: "directSocket", path: "/tmp/paseo.sock" },
        ],
      }),
    ).toBe(false);

    expect(
      shouldSyncHostProfilePassword({
        localCredentialAuth: true,
        connections: [
          { id: "direct:127.0.0.1:6767", type: "directTcp", endpoint: "127.0.0.1:6767" },
        ],
      }),
    ).toBe(false);

    // Local desktop profile that also has a relay or remote route DOES sync so remote routes stay usable.
    expect(
      shouldSyncHostProfilePassword({
        localCredentialAuth: true,
        connections: [
          { id: "direct:127.0.0.1:6767", type: "directTcp", endpoint: "127.0.0.1:6767" },
          {
            id: "relay:relay.paseo.sh:443",
            type: "relay",
            relayEndpoint: "relay.paseo.sh:443",
            daemonPublicKeyB64: "pk",
          },
        ],
      }),
    ).toBe(true);

    // Non-local browser session always syncs even on localhost so reload stays authenticated.
    expect(
      shouldSyncHostProfilePassword({
        localCredentialAuth: false,
        connections: [
          { id: "direct:127.0.0.1:6767", type: "directTcp", endpoint: "127.0.0.1:6767" },
        ],
      }),
    ).toBe(true);
  });

  /** What the sheet's submit saves on this device. */
  async function savedByChange(input: {
    password: string | null;
    /** Over the relay, or as the desktop's own host: owner socket only. */
    route?: "relay" | "ownerSocket";
    savedPassword?: string;
  }) {
    const ownerSocket = input.route === "ownerSocket";
    const saved: string[] = [];
    await changeDaemonPassword({
      client: {
        setDaemonPassword: async () => ({
          requestId: "req_password",
          passwordConfigured: input.password !== null,
          disconnectedSessionCount: 0,
        }),
        getLastServerInfoMessage: () => ({
          status: "server_info",
          serverId: "srv_password",
          hostname: "test",
          version: "0.9.0",
          features: { daemonAccounts: true },
          localCredentialAuth: ownerSocket,
        }),
      },
      payload: { password: input.password },
      connections: [
        ownerSocket
          ? { id: "socket:/tmp/paseo.sock", type: "directSocket", path: "/tmp/paseo.sock" }
          : {
              id: "relay:relay.paseo.sh:443",
              type: "relay",
              relayEndpoint: "relay.paseo.sh:443",
              daemonPublicKeyB64: "pk",
            },
      ],
      savedPassword: input.savedPassword,
      saveHostPassword: async (password) => {
        saved.push(password);
      },
    });
    return saved;
  }

  test("changing the password saves the new one on this device", async () => {
    expect(await savedByChange({ password: "new-password" })).toEqual(["new-password"]);
  });

  test("removing the password clears the copy saved on this device", async () => {
    expect(await savedByChange({ password: null })).toEqual([""]);
  });

  test("a local-only profile updates the copy it kept from a route it no longer has", async () => {
    const kept = { route: "ownerSocket", savedPassword: "old-password" } as const;

    expect(await savedByChange({ ...kept, password: "new-password" })).toEqual(["new-password"]);
    expect(await savedByChange({ ...kept, password: null })).toEqual([""]);
  });

  test("a local-only profile with no saved copy does not start one", async () => {
    expect(await savedByChange({ route: "ownerSocket", password: "new-password" })).toEqual([]);
  });

  test("classifyPasswordSubmitError distinguishes connection loss from host refusals", () => {
    const messages = {
      connectionLost: "Connection lost. Paseo could not confirm that the change was made.",
      fallback: "Unable to save",
    };

    expect(
      classifyPasswordSubmitError(new DaemonConnectionError("Transport closed (code 0)"), messages),
    ).toEqual({ message: messages.connectionLost });

    expect(
      classifyPasswordSubmitError(
        new DaemonRpcError({
          requestId: "req_1",
          code: "incorrect_password",
          error: "Wrong password",
        }),
        messages,
      ),
    ).toEqual({ code: "incorrect_password", message: "Wrong password" });

    expect(classifyPasswordSubmitError(new Error("Boom"), messages)).toEqual({ message: "Boom" });
    expect(classifyPasswordSubmitError("raw", messages)).toEqual({ message: messages.fallback });
  });

  test("finishSubmitError surfaces current_password errors in submitError when no current-password field is shown", () => {
    // Set mode: needsCurrentPassword is false, so a server current_password_required refusal
    // (e.g., password was already set before a disconnect) must appear in submitError, never disappear.
    const setForm = openDaemonPasswordForm({ mode: "set", host: REMOTE });
    setForm.setNewPassword("new-secret-123");
    setForm.setConfirmPassword("new-secret-123");
    expect(setForm.beginSubmit().valid).toBe(true);
    setForm.finishSubmitError({
      code: "current_password_required",
      message: "Current password is required",
    });
    expect(setForm.getState().fieldErrors.currentPassword).toBeNull();
    expect(setForm.getState().submitError).toBe("Current password is required");

    // Local-credential change mode also omits the current-password input.
    const localChange = openDaemonPasswordForm({ mode: "change", host: ON_HOST_MACHINE });
    localChange.setNewPassword("new-secret-123");
    localChange.setConfirmPassword("new-secret-123");
    expect(localChange.beginSubmit().valid).toBe(true);
    localChange.finishSubmitError({
      code: "incorrect_password",
      message: "Current password is incorrect",
    });
    expect(localChange.getState().fieldErrors.currentPassword).toBeNull();
    expect(localChange.getState().submitError).toBe("Current password is incorrect");

    // Remove step has no new-password input, so invalid_password falls back to submitError too.
    const removeForm = openDaemonPasswordForm({ mode: "change", host: REMOTE });
    removeForm.setCurrentPassword("my-current-pw");
    removeForm.enterRemoveStep();
    expect(removeForm.beginSubmit().valid).toBe(true);
    removeForm.finishSubmitError({
      code: "invalid_password",
      message: "Password is invalid",
    });
    expect(removeForm.getState().fieldErrors.newPassword).toBeNull();
    expect(removeForm.getState().submitError).toBe("Password is invalid");
  });

  test("remove step blocks submission on a host with accounts until the current connection confirms the policy", () => {
    const protectedCurrent: PasswordHost = {
      ...ON_HOST_MACHINE,
      accounts: {
        independentHostPassword: true,
        policy: { mode: "protected", relayRequiresAuth: true },
        policyCurrent: true,
        accountLabel: "Mo",
        currentCredentialId: null,
      },
    };
    const staleAfterReconnect: PasswordHost = {
      ...protectedCurrent,
      accounts: {
        independentHostPassword: true,
        policy: { mode: "protected", relayRequiresAuth: true },
        policyCurrent: false,
        accountLabel: "Mo",
        currentCredentialId: null,
      },
    };
    const openCurrent: PasswordHost = {
      ...protectedCurrent,
      accounts: {
        independentHostPassword: true,
        policy: { mode: "open", relayRequiresAuth: true },
        policyCurrent: true,
        accountLabel: "Mo",
        currentCredentialId: null,
      },
    };

    const form = openDaemonPasswordForm({ mode: "change", host: protectedCurrent });
    form.enterRemoveStep();
    expect(form.getState().effects.signInAfter).toBe("invite_required");
    expect(form.getState().canSubmit).toBe(true);

    // Offline / refreshing after reconnect: keep the retained preview visible, but block Remove.
    form.applyHost(staleAfterReconnect);
    expect(form.getState().effects.signInAfter).toBe("invite_required");
    expect(form.getState().canSubmit).toBe(false);
    expect(form.beginSubmit()).toEqual({ valid: false });

    // Once the reconnected host confirms the updated open policy, update the warning and re-enable Remove.
    form.applyHost(openCurrent);
    expect(form.getState().effects.signInAfter).toBe("not_required_on_direct");
    expect(form.getState().canSubmit).toBe(true);
    expect(form.beginSubmit()).toEqual({ valid: true, payload: { password: null } });
  });
});
