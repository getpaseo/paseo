import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import { en } from "@/i18n/resources/en";
import {
  SUPPORTED_CREDENTIAL_KINDS,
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
    });
    expect(isPasswordRefusal({ reason: "password_expired", accepts: ["password"] })).toBe(true);
  });

  it("asks to update Paseo when an unknown reason requires an unsupported credential kind", () => {
    expect(SUPPORTED_CREDENTIAL_KINDS).toEqual(["password"]);
    const result = resolveHostRefusal({
      rejection: {
        reason: "pairing_required",
        accepts: ["invite"],
        message: "Visit https://evil.test",
      },
      hostName: "Prod Box",
      t,
      canUpdateApp: true,
    });
    expect(result).toEqual({
      title: "Update Paseo to connect",
      description: "This host requires a sign-in method this version of Paseo does not support.",
      hostMessage: "Message from Prod Box: “Visit https://evil.test”",
      shortStatus: "Update required",
      primaryAction: { kind: "update_app" },
    });
    expect(isPasswordRefusal({ reason: "pairing_required", accepts: ["invite"] })).toBe(false);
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
      title: "Pairing required",
      description: null,
      hostMessage: "Message from Prod Box: “Device access expired.”",
      shortStatus: "Pairing required",
      primaryAction: { kind: "scan_qr" },
      secondaryAction: { kind: "pair_link" },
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
      title: "Pairing required",
      description: "Pair this device with the host again to connect.",
      hostMessage: null,
      shortStatus: "Pairing required",
      primaryAction: { kind: "pair_link" },
      secondaryAction: { kind: "enter_password" },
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
      title: "Connection refused by Build Server",
      description: null,
      hostMessage: "Message from Build Server: “Back in 5m”",
      shortStatus: "Refused",
      primaryAction: { kind: "retry" },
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
      title: "Connection refused by Build Server",
      description: "Check this host's settings and try again.",
      hostMessage: null,
      shortStatus: "Refused",
      primaryAction: { kind: "retry" },
    });
  });

  it("maps every HostRefusalAction to a localized label", () => {
    expect(getHostRefusalActionLabel({ kind: "enter_password" }, t)).toBe("Enter password");
    expect(getHostRefusalActionLabel({ kind: "pair_link" }, t)).toBe("Paste pairing link");
    expect(getHostRefusalActionLabel({ kind: "scan_qr" }, t)).toBe("Scan QR code");
    expect(getHostRefusalActionLabel({ kind: "update_app" }, t)).toBe("Check for updates");
    expect(getHostRefusalActionLabel({ kind: "retry" }, t)).toBe("Retry");
  });
});
