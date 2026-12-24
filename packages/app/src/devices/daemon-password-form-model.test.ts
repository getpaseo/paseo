import { describe, expect, test } from "vitest";
import {
  DAEMON_PASSWORD_MAX_BYTES,
  DAEMON_PASSWORD_MIN_CHARS,
  daemonPasswordChange,
  openDaemonPasswordForm,
  passwordStepCopy,
  shouldSyncHostProfilePassword,
} from "./daemon-password-form-model";

describe("daemon password form model", () => {
  test("disabling access control removes the password and cannot become a password change", () => {
    const form = openDaemonPasswordForm({
      mode: "disableAccessControl",
      isLocalCredential: false,
    });

    form.backToChangeStep();
    expect(form.getState().step).toBe("disableAccessControl");

    expect(form.beginSubmit()).toEqual({ valid: false });
    expect(form.getState().fieldErrors.currentPassword).toBe("current_password_required");

    form.setCurrentPassword("secret-pass");
    expect(form.beginSubmit()).toEqual({
      valid: true,
      payload: { password: null, currentPassword: "secret-pass" },
    });
  });

  test("set mode validates min 8 chars, max 72 UTF-8 bytes, and confirmation match", () => {
    const form = openDaemonPasswordForm({
      mode: "set",
      isLocalCredential: false,
    });
    expect(form.getState()).toMatchObject({
      step: "set",
      isLocalCredential: false,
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
    form.finishSubmitSuccess();
    expect(form.getState().submitting).toBe(false);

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
      isLocalCredential: false,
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
      isLocalCredential: true,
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
      isLocalCredential: false,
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

  /** What the sheet's submit saves on this device, over a relay connection. */
  async function savedByChange(input: {
    features: { daemonAccounts?: boolean; accessControlOffWithPassword?: boolean };
    password: string | null;
    currentCredentialId?: string;
  }) {
    const saved: string[] = [];
    await daemonPasswordChange({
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
          features: input.features,
          currentCredentialId: input.currentCredentialId,
        }),
      },
      payload: { password: input.password },
      connections: [
        {
          id: "relay:relay.paseo.sh:443",
          type: "relay",
          relayEndpoint: "relay.paseo.sh:443",
          daemonPublicKeyB64: "pk",
        },
      ],
      saveHostPassword: async (password) => {
        saved.push(password);
      },
    }).apply();
    return saved;
  }

  const coupledHost = { daemonAccounts: true };
  const independentHost = { daemonAccounts: true, accessControlOffWithPassword: true };

  test.each([
    ["changing", "new-password"],
    ["removing", null],
  ])(
    "%s the password of a host with accounts drops any copy saved on this device",
    async (_name, password) => {
      expect(await savedByChange({ features: coupledHost, password })).toEqual([""]);
    },
  );

  test("setting a password saves it while the host holds no key for this device", async () => {
    expect(await savedByChange({ features: independentHost, password: "new-password" })).toEqual([
      "new-password",
    ]);
  });

  test.each([
    ["changing", "new-password", "cred_this_device"],
    ["removing", null, "cred_this_device"],
    ["removing", null, undefined],
  ])(
    "%s the password saves nothing when this device can return without it",
    async (_name, password, currentCredentialId) => {
      expect(
        await savedByChange({ features: independentHost, password, currentCredentialId }),
      ).toEqual([""]);
    },
  );

  test("changing the password of a host from before accounts saves the new one", async () => {
    expect(await savedByChange({ features: {}, password: "new-password" })).toEqual([
      "new-password",
    ]);
  });
});

describe("password sheet copy", () => {
  const coupled = { daemonAccounts: true };
  const independent = { daemonAccounts: true, accessControlOffWithPassword: true };
  const off = { mode: "open", relayRequiresAuth: false } as const;
  const relayOnly = { mode: "open", relayRequiresAuth: true } as const;
  const everywhere = { mode: "protected", relayRequiresAuth: true } as const;

  test.each([
    { policy: off, state: "noSignIn" },
    { policy: relayOnly, state: "relayOnly" },
    { policy: everywhere, state: "inviteRequired" },
  ])("removing the password states who can connect afterwards: $state", ({ policy, state }) => {
    expect(passwordStepCopy({ step: "remove", features: independent, policy })).toEqual({
      titleKey: `devices.password.removeAfter.${state}.title`,
      messageKey: `devices.password.removeAfter.${state}.body`,
      showsRelayLatchWarning: false,
    });
  });

  test("removing the password states nothing before the host's access state arrives", () => {
    expect(
      passwordStepCopy({ step: "remove", features: independent, policy: undefined }),
    ).toBeNull();
  });

  test("setting a password claims nothing about access control", () => {
    expect(passwordStepCopy({ step: "set", features: independent, policy: undefined })).toEqual({
      messageKey: "devices.password.setInfoAccounts",
      showsRelayLatchWarning: false,
    });
  });

  test.each([
    {
      step: "set" as const,
      features: coupled,
      messageKey: "devices.password.setInfoAccessControl",
      showsRelayLatchWarning: true,
    },
    {
      step: "remove" as const,
      features: coupled,
      messageKey: "devices.password.removeWarningKeepsAccessControl",
      showsRelayLatchWarning: false,
    },
    {
      step: "set" as const,
      features: {},
      messageKey: "devices.password.setInfo",
      showsRelayLatchWarning: false,
    },
    {
      step: "remove" as const,
      features: {},
      messageKey: "devices.password.removeWarning",
      showsRelayLatchWarning: false,
    },
  ])(
    "a host where a password holds access control keeps its copy: $messageKey",
    ({ step, features, messageKey, showsRelayLatchWarning }) => {
      expect(passwordStepCopy({ step, features, policy: undefined })).toEqual({
        messageKey,
        showsRelayLatchWarning,
      });
    },
  );
});
