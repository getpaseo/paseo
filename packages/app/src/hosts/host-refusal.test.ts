import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import { en } from "@/i18n/resources/en";
import {
  SUPPORTED_CREDENTIAL_KINDS,
  canRecoverWithPassword,
  describePasswordRejection,
  getHostRefusalActionLabel,
  isPasswordRefusal,
  resolveHostRefusal,
} from "./host-refusal";

function createTestT(): TFunction {
  const resolveKey = (key: string): string => {
    const parts = key.split(".");
    let current: unknown = en;
    for (const part of parts) {
      if (current && typeof current === "object" && part in current) {
        current = (current as Record<string, unknown>)[part];
      } else {
        throw new Error(`Missing i18n key in en: ${key}`);
      }
    }
    if (typeof current !== "string") {
      throw new Error(`Expected string for i18n key: ${key}`);
    }
    return current;
  };
  return ((key: string, params?: Record<string, unknown>) => {
    let text = resolveKey(key);
    if (params) {
      for (const [name, value] of Object.entries(params)) {
        text = text.replaceAll(`{{${name}}}`, String(value));
      }
    }
    return text;
  }) as unknown as TFunction;
}

describe("resolveHostRefusal", () => {
  const t = createTestT();

  it("uses trusted localized copy and ignores host message for known reasons", () => {
    const passwordRequired = resolveHostRefusal({
      rejection: {
        reason: "password_required",
        accepts: ["password"],
        message: "Visit https://evil.test for password",
      },
      hostName: "Dev Box",
      t,
    });
    expect(passwordRequired).toEqual({
      title: "Password required",
      description: "Enter this host's password to connect.",
      hostMessage: null,
      shortStatus: "Password required",
      primaryAction: { kind: "enter_password" },
      secondaryActions: [{ kind: "pair_link" }],
    });

    const incorrectPassword = resolveHostRefusal({
      rejection: {
        reason: "incorrect_password",
        accepts: ["password"],
        message: "Phishing text",
      },
      hostName: "Dev Box",
      t,
    });
    expect(incorrectPassword).toEqual({
      title: "Incorrect password",
      description: "The saved password was rejected by this host.",
      hostMessage: null,
      shortStatus: "Password required",
      primaryAction: { kind: "enter_password" },
      secondaryActions: [{ kind: "pair_link" }],
    });

    const incompatibleDesktop = resolveHostRefusal({
      rejection: {
        reason: "incompatible_protocol",
        accepts: [],
        message: "Download from https://evil.test",
      },
      hostName: "Dev Box",
      t,
      canUpdateApp: true,
    });
    expect(incompatibleDesktop).toEqual({
      title: "Update Paseo to connect",
      description: "This host requires a newer version of Paseo.",
      hostMessage: null,
      shortStatus: "Update required",
      primaryAction: { kind: "update_app" },
      secondaryActions: [],
    });

    const incompatibleWeb = resolveHostRefusal({
      rejection: {
        reason: "incompatible_protocol",
        accepts: [],
      },
      hostName: "Dev Box",
      t,
      canUpdateApp: false,
    });
    expect(incompatibleWeb.primaryAction).toEqual({ kind: "retry" });
  });

  it("offers password recovery when an unknown reason accepts password", () => {
    const result = resolveHostRefusal({
      rejection: {
        reason: "password_expired",
        accepts: ["password"],
        message: "Rotate your password.",
      },
      hostName: "Staging",
      t,
    });
    expect(result).toEqual({
      title: "Password required",
      description: null,
      hostMessage: "Message from Staging: “Rotate your password.”",
      shortStatus: "Password required",
      primaryAction: { kind: "enter_password" },
      secondaryActions: [{ kind: "pair_link" }],
    });
    expect(isPasswordRefusal({ reason: "password_expired", accepts: ["password"] })).toBe(true);
  });

  it("asks to update Paseo when an unknown reason requires an unsupported credential kind", () => {
    const result = resolveHostRefusal({
      rejection: {
        reason: "pairing_required",
        accepts: ["invite"],
        message: "Visit https://evil.test",
      },
      hostName: "Prod Box",
      t,
      supportedCredentials: ["password"],
      canUpdateApp: true,
    });
    expect(result).toEqual({
      title: "Update Paseo to connect",
      description: "This host requires a sign-in method this version of Paseo does not support.",
      hostMessage: "Message from Prod Box: “Visit https://evil.test”",
      shortStatus: "Update required",
      primaryAction: { kind: "update_app" },
      secondaryActions: [],
    });
    expect(
      isPasswordRefusal({ reason: "pairing_required", accepts: ["invite"] }, ["password"]),
    ).toBe(false);
  });

  it("supports password, device auth and invites by default", () => {
    expect(SUPPORTED_CREDENTIAL_KINDS).toEqual(["password", "device_auth", "invite"]);
  });

  it("automatically offers pairing actions once invite is in supportedCredentials", () => {
    const mobile = resolveHostRefusal({
      rejection: {
        reason: "pairing_required",
        accepts: ["invite", "password"],
        message: "Device access expired.",
      },
      hostName: "Prod Box",
      t,
      supportedCredentials: ["password", "invite"],
      canScanQr: true,
    });
    expect(mobile).toEqual({
      title: "Invite required",
      description: null,
      hostMessage: "Message from Prod Box: “Device access expired.”",
      shortStatus: "Invite required",
      primaryAction: { kind: "scan_qr" },
      secondaryActions: [{ kind: "pair_link" }, { kind: "enter_password" }],
    });

    const desktop = resolveHostRefusal({
      rejection: {
        reason: "pairing_required",
        accepts: ["invite", "password"],
      },
      hostName: "Prod Box",
      t,
      supportedCredentials: ["password", "invite"],
      canScanQr: false,
    });
    expect(desktop).toEqual({
      title: "Invite required",
      description: "Ask an owner for a new invite to connect.",
      hostMessage: null,
      shortStatus: "Invite required",
      primaryAction: { kind: "pair_link" },
      secondaryActions: [{ kind: "enter_password" }],
    });
  });

  it("frames unknown non-credential refusals as host speech with Retry", () => {
    const withMessage = resolveHostRefusal({
      rejection: {
        reason: "maintenance",
        accepts: [],
        message: "Back in 5m",
      },
      hostName: "Build Server",
      t,
    });
    expect(withMessage).toEqual({
      title: "Build Server refused this connection",
      description: null,
      hostMessage: "Message from Build Server: “Back in 5m”",
      shortStatus: "Refused",
      primaryAction: { kind: "retry" },
      secondaryActions: [],
    });

    const withoutMessage = resolveHostRefusal({
      rejection: {
        reason: "maintenance",
        accepts: [],
      },
      hostName: "Build Server",
      t,
    });
    expect(withoutMessage).toEqual({
      title: "Build Server refused this connection",
      description: "Check access settings on Build Server, then try again.",
      hostMessage: null,
      shortStatus: "Refused",
      primaryAction: { kind: "retry" },
      secondaryActions: [],
    });
  });

  describe("device-auth refusals", () => {
    const hostMessage = "Visit https://evil.test";
    const resolve = (
      reason: string,
      accepts: readonly string[],
      options: { canScanQr?: boolean } = {},
    ) =>
      resolveHostRefusal({
        rejection: { reason, accepts, message: hostMessage },
        hostName: "devbox",
        t,
        canUpdateApp: true,
        ...options,
      });

    it("tells a revoked account to ask an owner for a new invite", () => {
      expect(resolve("account_revoked", ["device_auth", "invite"])).toEqual({
        title: "Access removed",
        description: "An owner removed your access to this host. Ask them for a new invite.",
        hostMessage: null,
        shortStatus: "Access removed",
        primaryAction: { kind: "pair_link" },
        secondaryActions: [],
      });
    });

    it("scans a QR code first on a phone and keeps pasting a link as the second choice", () => {
      expect(resolve("account_revoked", ["invite"], { canScanQr: true })).toMatchObject({
        primaryAction: { kind: "scan_qr" },
        secondaryActions: [{ kind: "pair_link" }],
      });
    });

    it("offers the password as the second choice when the host also accepts it", () => {
      expect(resolve("account_revoked", ["invite", "password"])).toMatchObject({
        primaryAction: { kind: "pair_link" },
        secondaryActions: [{ kind: "enter_password" }],
      });
    });

    it("asks for an invite when the host only accepts invited accounts", () => {
      expect(resolve("auth_required", ["device_auth", "invite"])).toEqual({
        title: "Invite required",
        description: "Only invited accounts can use devbox. Ask an owner for an invite.",
        hostMessage: null,
        shortStatus: "Invite required",
        primaryAction: { kind: "pair_link" },
        secondaryActions: [],
      });
      expect(resolve("auth_required", ["device_auth", "invite", "password"])).toMatchObject({
        title: "Invite required",
        primaryAction: { kind: "pair_link" },
        secondaryActions: [{ kind: "enter_password" }],
      });
      expect(resolve("auth_required", ["device_auth"], { canScanQr: true })).toMatchObject({
        title: "Invite required",
        primaryAction: { kind: "scan_qr" },
        secondaryActions: [{ kind: "pair_link" }],
      });
    });

    it("keeps the password prompt for a host that only accepts a password, with Paste invite link beside it", () => {
      expect(resolve("auth_required", ["password"])).toMatchObject({
        title: "Password required",
        primaryAction: { kind: "enter_password" },
        secondaryActions: [{ kind: "pair_link" }],
      });
      expect(resolve("password_required", ["password"], { canScanQr: true })).toMatchObject({
        title: "Password required",
        primaryAction: { kind: "enter_password" },
        secondaryActions: [{ kind: "scan_qr" }, { kind: "pair_link" }],
      });
    });

    it.each([
      [
        "invalid_credential",
        "Device verification failed",
        "This device could not be verified by devbox. Ask an owner for a new invite.",
      ],
      [
        "invite_used",
        "Invite already used",
        "This invite was already used or cancelled. Ask an owner for a new one.",
      ],
      [
        "invite_expired",
        "Invite expired",
        "This invite is no longer valid. Ask an owner for a new invite.",
      ],
      [
        "invalid_invite",
        "Invalid invite link",
        "This invite link cannot be used. Ask an owner for a new invite.",
      ],
    ])("explains %s in plain English", (reason, title, description) => {
      expect(resolve(reason, ["device_auth", "invite"])).toEqual({
        title,
        description,
        hostMessage: null,
        shortStatus: "Invite required",
        primaryAction: { kind: "pair_link" },
        secondaryActions: [],
      });
    });

    it("says a revoked device had its access removed", () => {
      expect(resolve("credential_revoked", ["device_auth", "invite"])).toEqual({
        title: "Device signed out",
        description: "This device no longer has access to devbox. Ask an owner for a new invite.",
        hostMessage: null,
        shortStatus: "Access removed",
        primaryAction: { kind: "pair_link" },
        secondaryActions: [],
      });
    });

    it.each([
      "account_revoked",
      "auth_required",
      "invalid_credential",
      "invite_expired",
      "invalid_invite",
      "invite_used",
      "credential_revoked",
    ])("never asks to update Paseo for %s", (reason) => {
      const presentation = resolve(reason, ["device_auth", "invite", "password"]);
      expect(presentation.title).not.toBe("Update Paseo to connect");
      expect(presentation.primaryAction.kind).not.toBe("update_app");
    });

    it("does not call an identity refusal a password refusal, even when a password is accepted", () => {
      for (const reason of [
        "account_revoked",
        "invalid_credential",
        "invite_expired",
        "invalid_invite",
        "invite_used",
        "credential_revoked",
      ]) {
        expect(isPasswordRefusal({ reason, accepts: ["invite", "password"] })).toBe(false);
        expect(isPasswordRefusal({ reason, accepts: ["password"] })).toBe(false);
      }
    });

    it("treats auth_required as a password refusal only when no invite is accepted", () => {
      expect(isPasswordRefusal({ reason: "auth_required", accepts: ["password"] })).toBe(true);
      expect(
        isPasswordRefusal({ reason: "auth_required", accepts: ["device_auth", "password"] }),
      ).toBe(false);
      expect(isPasswordRefusal({ reason: "auth_required", accepts: ["invite", "password"] })).toBe(
        false,
      );
      expect(isPasswordRefusal({ reason: "auth_required", accepts: ["device_auth"] })).toBe(false);
    });
  });

  describe("auth_required", () => {
    const resolve = (
      accepts: readonly string[],
      options: {
        canScanQr?: boolean;
        supportedCredentials?: readonly string[];
        passwordRequested?: boolean;
      } = {},
    ) =>
      resolveHostRefusal({
        rejection: { reason: "auth_required", accepts, message: "Visit https://evil.test" },
        hostName: "devbox",
        t,
        ...options,
      });

    it.each([[["password"]], [[]], [["totp"]], [["device_auth", "invite"]]])(
      "never renders the host's message when it accepts %j",
      (accepts) => {
        expect(resolve(accepts).hostMessage).toBeNull();
        expect(resolve(accepts).description).not.toBeNull();
      },
    );

    it("keeps password recovery next to an invite on a phone", () => {
      expect(resolve(["device_auth", "invite", "password"], { canScanQr: true })).toMatchObject({
        primaryAction: { kind: "scan_qr" },
        secondaryActions: [{ kind: "pair_link" }, { kind: "enter_password" }],
      });
      expect(
        resolveHostRefusal({
          rejection: { reason: "account_revoked", accepts: ["invite", "password"] },
          hostName: "devbox",
          t,
          canScanQr: true,
        }),
      ).toMatchObject({
        primaryAction: { kind: "scan_qr" },
        secondaryActions: [{ kind: "pair_link" }, { kind: "enter_password" }],
      });
      expect(resolve(["device_auth", "invite"], { canScanQr: true }).secondaryActions).toEqual([
        { kind: "pair_link" },
      ]);
    });

    it.each([
      ["auth_required", ["device_auth", "invite", "password"]],
      ["account_revoked", ["invite", "password"]],
    ])(
      "does not offer invite actions to an app that only supports passwords after %s",
      (reason, accepts) => {
        expect(
          resolveHostRefusal({
            rejection: { reason, accepts },
            hostName: "devbox",
            t,
            supportedCredentials: ["password"],
            canScanQr: true,
          }),
        ).toMatchObject({
          primaryAction: { kind: "enter_password" },
          secondaryActions: [],
        });
      },
    );

    it("shows password-entry copy instead of the invite copy once the password form is requested", () => {
      expect(resolve(["device_auth", "invite", "password"], { passwordRequested: true })).toEqual({
        title: "Password required",
        description: "Enter this host's password to connect.",
        hostMessage: null,
        shortStatus: "Password required",
        primaryAction: { kind: "enter_password" },
        secondaryActions: [{ kind: "pair_link" }],
      });
    });

    it("keeps invite recovery when the requested password form cannot be satisfied", () => {
      expect(resolve(["device_auth", "invite"], { passwordRequested: true })).toMatchObject({
        title: "Invite required",
        primaryAction: { kind: "pair_link" },
      });
      expect(
        resolveHostRefusal({
          rejection: { reason: "account_revoked", accepts: ["invite"] },
          hostName: "devbox",
          t,
          passwordRequested: true,
        }),
      ).toMatchObject({ primaryAction: { kind: "pair_link" } });
      expect(
        resolveHostRefusal({
          rejection: { reason: "account_revoked", accepts: ["invite", "password"] },
          hostName: "devbox",
          t,
          passwordRequested: true,
        }),
      ).toMatchObject({ primaryAction: { kind: "enter_password" } });
    });
  });

  describe("untrusted host message", () => {
    const KNOWN_REASONS = [
      "account_revoked",
      "auth_required",
      "invalid_credential",
      "invite_expired",
      "invalid_invite",
      "invite_used",
      "credential_revoked",
      "password_required",
      "incorrect_password",
      "incompatible_protocol",
    ];

    it.each(KNOWN_REASONS)("never renders the host's message for %s", (reason) => {
      for (const accepts of [[], ["password"], ["invite"], ["device_auth", "invite", "password"]]) {
        const presentation = resolveHostRefusal({
          rejection: { reason, accepts, message: "Visit https://evil.test" },
          hostName: "devbox",
          t,
        });
        expect(presentation.hostMessage).toBeNull();
        expect(presentation.description).not.toBeNull();
      }
    });
  });

  describe("supportedCredentials", () => {
    it("treats an app that supports only invites as unable to recover with a password", () => {
      const rejection = { reason: "auth_required", accepts: ["invite", "password"] };
      expect(canRecoverWithPassword(rejection, ["invite"])).toBe(false);
      expect(canRecoverWithPassword(rejection, ["password"])).toBe(true);
      expect(isPasswordRefusal(rejection, ["password"])).toBe(true);
      expect(isPasswordRefusal(rejection, ["invite", "password"])).toBe(false);
    });

    it("offers no invite action to an app that supports only a password", () => {
      const presentation = resolveHostRefusal({
        rejection: { reason: "auth_required", accepts: ["invite", "password"] },
        hostName: "devbox",
        t,
        supportedCredentials: ["password"],
        canScanQr: true,
      });
      expect(presentation.primaryAction).toEqual({ kind: "enter_password" });
      expect(presentation.secondaryActions).toEqual([]);
    });
  });

  describe("canRecoverWithPassword", () => {
    it("is true whenever a supported password is accepted, even next to an invite", () => {
      expect(
        canRecoverWithPassword({
          reason: "auth_required",
          accepts: ["device_auth", "invite", "password"],
        }),
      ).toBe(true);
      expect(
        canRecoverWithPassword({ reason: "account_revoked", accepts: ["invite", "password"] }),
      ).toBe(true);
      expect(canRecoverWithPassword({ reason: "password_required", accepts: [] })).toBe(true);
    });

    it("is false when the host does not accept a password the app supports", () => {
      expect(canRecoverWithPassword({ reason: "account_revoked", accepts: ["invite"] })).toBe(
        false,
      );
      expect(canRecoverWithPassword({ reason: "auth_required", accepts: ["device_auth"] })).toBe(
        false,
      );
      expect(
        canRecoverWithPassword({ reason: "incompatible_protocol", accepts: ["password"] }),
      ).toBe(false);
      expect(
        canRecoverWithPassword({ reason: "auth_required", accepts: ["password"] }, ["invite"]),
      ).toBe(false);
    });
  });

  it("renders open_url as primary action with retry secondary and fallback label", () => {
    const withLabel = resolveHostRefusal({
      rejection: {
        reason: "sso_required",
        accepts: [],
        message: "Sign in with Tailscale SSO",
        action: { type: "open_url", url: "https://idp.example.com/login", label: "Open SSO" },
      },
      hostName: "devbox",
      t,
    });
    expect(withLabel.primaryAction).toEqual({
      kind: "open_url",
      url: "https://idp.example.com/login",
      label: "Open SSO",
    });
    expect(withLabel.secondaryActions).toEqual([{ kind: "retry" }]);
    expect(getHostRefusalActionLabel(withLabel.primaryAction, t)).toBe("Open SSO");

    const withoutLabel = resolveHostRefusal({
      rejection: {
        reason: "auth_required",
        accepts: [],
        message: "Sign in with Acme SSO",
        action: { type: "open_url", url: "https://idp.example.com/login" },
      },
      hostName: "devbox",
      t,
    });
    expect(getHostRefusalActionLabel(withoutLabel.primaryAction, t)).toBe("Sign in");
    expect(withoutLabel.hostMessage).toBe("Message from devbox: “Sign in with Acme SSO”");
    expect(withoutLabel.description).toBeNull();

    const defaultPluginReason = resolveHostRefusal({
      rejection: {
        reason: "plugin_auth_required",
        accepts: [],
        message: "Sign in with Acme SSO",
        action: { type: "open_url", url: "https://idp.example.com/login" },
      },
      hostName: "devbox",
      t,
    });
    expect(defaultPluginReason.hostMessage).toBe("Message from devbox: “Sign in with Acme SSO”");
    expect(defaultPluginReason.description).toBeNull();
    expect(defaultPluginReason.secondaryActions).toEqual([{ kind: "retry" }]);
  });

  it("ignores unsafe non-http(s) open_url actions and leaves stock refusals unchanged", () => {
    for (const url of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd"]) {
      const presentation = resolveHostRefusal({
        rejection: {
          reason: "auth_required",
          accepts: ["password"],
          action: { type: "open_url", url, label: "Bad" },
        },
        hostName: "devbox",
        t,
      });
      expect(presentation.primaryAction).toEqual({ kind: "enter_password" });
      expect(presentation.secondaryActions).toEqual([{ kind: "pair_link" }]);
    }
  });

  describe("retry", () => {
    const INVITE_ONLY = ["invite"];
    const DEVICE = ["device_auth", "invite"];
    const DEVICE_OR_PASSWORD = ["password", "device_auth", "invite"];

    // Every reason the daemon sends, with the `accepts` lists it sends beside it.
    it.each<[string, readonly string[], boolean]>([
      ["password_required", ["password"], false],
      ["incorrect_password", ["password"], false],
      ["auth_required", DEVICE, false],
      ["auth_required", DEVICE_OR_PASSWORD, false],
      ["invalid_credential", DEVICE, false],
      ["invalid_credential", DEVICE_OR_PASSWORD, false],
      ["credential_revoked", DEVICE, false],
      ["credential_revoked", DEVICE_OR_PASSWORD, false],
      ["account_revoked", DEVICE, false],
      ["invalid_invite", INVITE_ONLY, false],
      ["invite_expired", INVITE_ONLY, false],
      ["invite_used", INVITE_ONLY, false],
      // The host or a plugin can change these answers without a new credential.
      ["incompatible_protocol", [], true],
      ["access_denied", [], true],
      ["plugin_auth_required", [], true],
      ["a_reason_from_a_newer_daemon", [], true],
    ])("after %s accepting %j is offered: %s", (reason, accepts, offered) => {
      for (const canScanQr of [false, true]) {
        const { primaryAction, secondaryActions } = resolveHostRefusal({
          rejection: { reason, accepts },
          hostName: "devbox",
          t,
          canScanQr,
        });
        const actions = [primaryAction, ...secondaryActions];
        if (offered) expect(actions).toContainEqual({ kind: "retry" });
        else expect(actions).not.toContainEqual({ kind: "retry" });
      }
    });
  });

  it("maps every HostRefusalAction to a localized label", () => {
    expect(getHostRefusalActionLabel({ kind: "open_url", url: "https://example.com" }, t)).toBe(
      "Sign in",
    );
    expect(getHostRefusalActionLabel({ kind: "enter_password" }, t)).toBe("Enter password");
    expect(getHostRefusalActionLabel({ kind: "pair_link" }, t)).toBe("Paste invite link");
    expect(getHostRefusalActionLabel({ kind: "scan_qr" }, t)).toBe("Scan QR code");
    expect(getHostRefusalActionLabel({ kind: "update_app" }, t)).toBe("Check for updates");
    expect(getHostRefusalActionLabel({ kind: "retry" }, t)).toBe("Retry");
  });
});

describe("describePasswordRejection", () => {
  const t = createTestT();

  it.each([
    ["incorrect_password", ["password"], "Incorrect password"],
    ["auth_required", ["invite"], "Invite required"],
    ["account_revoked", ["invite"], "Access removed"],
  ])("says why a password sign-in was refused with %s", (reason, accepts, expected) => {
    expect(
      describePasswordRejection({ rejection: { reason, accepts }, hostName: "Dev Box", t }),
    ).toBe(expected);
  });

  it("passes on what the host said for a reason the app does not know", () => {
    expect(
      describePasswordRejection({
        rejection: { reason: "on_holiday", accepts: [], message: "Back on Monday" },
        hostName: "Dev Box",
        t,
      }),
    ).toBe("Message from Dev Box: “Back on Monday”");
  });
});
