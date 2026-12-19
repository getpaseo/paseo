import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import type { TFunction } from "i18next";

export const SUPPORTED_CREDENTIAL_KINDS = ["password", "device_auth", "invite"] as const;
export type SupportedCredentialKind = (typeof SUPPORTED_CREDENTIAL_KINDS)[number];

export type HostRefusalAction =
  | { kind: "enter_password" }
  | { kind: "pair_link" }
  | { kind: "scan_qr" }
  | { kind: "update_app" }
  | { kind: "retry" };

export interface HostRefusalPresentation {
  readonly title: string;
  readonly description: string | null;
  readonly hostMessage: string | null;
  readonly shortStatus: string;
  readonly primaryAction: HostRefusalAction;
  readonly secondaryAction?: HostRefusalAction;
  /** A phone offers scan and paste first, so password recovery follows as a third choice. */
  readonly tertiaryAction?: HostRefusalAction;
}

export interface ResolveHostRefusalOptions {
  readonly rejection: DaemonHelloRejection;
  readonly hostName: string;
  readonly t: TFunction;
  readonly supportedCredentials?: readonly string[];
  readonly canUpdateApp?: boolean;
  readonly canScanQr?: boolean;
  /** The password form is open, so show its copy instead of the refusal's own first step. */
  readonly passwordEntry?: boolean;
}

// The host knows this device or invite and refuses it. A password cannot fix these.
const IDENTITY_REFUSAL_REASONS: ReadonlySet<string> = new Set([
  "account_revoked",
  "invalid_credential",
  "invalid_invite",
  "invite_expired",
]);

const INVITE_CREDENTIAL_KINDS = ["invite", "device_auth"] as const;

// An app that supports neither credential cannot act on an invite refusal.
function supportsInviteCredential(supportedCredentials: readonly string[]): boolean {
  return INVITE_CREDENTIAL_KINDS.some((kind) => supportedCredentials.includes(kind));
}

function acceptsSupportedInvite(
  rejection: DaemonHelloRejection,
  supportedCredentials: readonly string[],
): boolean {
  return INVITE_CREDENTIAL_KINDS.some(
    (kind) => supportedCredentials.includes(kind) && rejection.accepts.includes(kind),
  );
}

/**
 * Whether entering a password is one way past this refusal. A host can offer it next to an
 * invite, so the password form must stay reachable wherever the refusal is shown.
 */
export function canRecoverWithPassword(
  rejection: DaemonHelloRejection,
  supportedCredentials: readonly string[] = SUPPORTED_CREDENTIAL_KINDS,
): boolean {
  if (rejection.reason === "password_required" || rejection.reason === "incorrect_password") {
    return true;
  }
  if (rejection.reason === "incompatible_protocol") {
    return false;
  }
  return supportedCredentials.includes("password") && rejection.accepts.includes("password");
}

/** Whether the password form is the first step, rather than an invite with a password beside it. */
export function isPasswordRefusal(
  rejection: DaemonHelloRejection,
  supportedCredentials: readonly string[] = SUPPORTED_CREDENTIAL_KINDS,
): boolean {
  if (rejection.reason === "password_required" || rejection.reason === "incorrect_password") {
    return true;
  }
  if (
    rejection.reason === "incompatible_protocol" ||
    (IDENTITY_REFUSAL_REASONS.has(rejection.reason) &&
      supportsInviteCredential(supportedCredentials))
  ) {
    return false;
  }
  return (
    supportedCredentials.includes("password") &&
    rejection.accepts.includes("password") &&
    !acceptsSupportedInvite(rejection, supportedCredentials)
  );
}

function resolveKnownHostRefusal(
  reason: string,
  t: TFunction,
  canUpdateApp: boolean,
): HostRefusalPresentation | null {
  // Known reasons ignore rejection.message completely and render only trusted client copy.
  if (reason === "password_required") {
    return {
      title: t("hostRefusal.passwordRequired.title"),
      description: t("hostRefusal.passwordRequired.description"),
      hostMessage: null,
      shortStatus: t("hostRefusal.shortStatus.passwordRequired"),
      primaryAction: { kind: "enter_password" },
    };
  }
  if (reason === "incorrect_password") {
    return {
      title: t("hostRefusal.incorrectPassword.title"),
      description: t("hostRefusal.incorrectPassword.description"),
      hostMessage: null,
      shortStatus: t("hostRefusal.shortStatus.passwordRequired"),
      primaryAction: { kind: "enter_password" },
    };
  }
  if (reason === "incompatible_protocol") {
    return {
      title: t("hostRefusal.updateRequired.title"),
      description: t("hostRefusal.updateRequired.incompatibleDescription"),
      hostMessage: null,
      shortStatus: t("hostRefusal.shortStatus.updateRequired"),
      primaryAction: canUpdateApp ? { kind: "update_app" } : { kind: "retry" },
    };
  }
  return null;
}

interface InviteRefusalCopy {
  readonly title: string;
  readonly description: string;
  readonly shortStatus: string;
}

/** Copy for a refusal that only a new invite can fix, or null when the reason is not one. */
function resolveInviteRefusalCopy(
  rejection: DaemonHelloRejection,
  hostName: string,
  supportedCredentials: readonly string[],
  t: TFunction,
): InviteRefusalCopy | null {
  if (!supportsInviteCredential(supportedCredentials)) return null;
  switch (rejection.reason) {
    case "account_revoked":
      return {
        title: t("hostRefusal.accessRevoked.title"),
        description: t("hostRefusal.accessRevoked.description"),
        shortStatus: t("hostRefusal.shortStatus.accessRevoked"),
      };
    case "invalid_credential":
      return {
        title: t("hostRefusal.deviceNotRecognized.title"),
        description: t("hostRefusal.deviceNotRecognized.description", { hostName }),
        shortStatus: t("hostRefusal.shortStatus.inviteRequired"),
      };
    case "invite_expired":
      return {
        title: t("hostRefusal.inviteExpired.title"),
        description: t("hostRefusal.inviteExpired.description"),
        shortStatus: t("hostRefusal.shortStatus.inviteRequired"),
      };
    case "invalid_invite":
      return {
        title: t("hostRefusal.invalidInvite.title"),
        description: t("hostRefusal.invalidInvite.description"),
        shortStatus: t("hostRefusal.shortStatus.inviteRequired"),
      };
    case "auth_required":
      // A password-only host keeps the password prompt.
      if (!acceptsSupportedInvite(rejection, supportedCredentials)) return null;
      return {
        title: t("hostRefusal.inviteRequired.title"),
        description: t("hostRefusal.inviteRequired.description", { hostName }),
        shortStatus: t("hostRefusal.shortStatus.inviteRequired"),
      };
    default:
      return null;
  }
}

interface InviteFollowUpActions {
  readonly secondaryAction?: HostRefusalAction;
  readonly tertiaryAction?: HostRefusalAction;
}

// Scan or paste leads. Entering the password stays reachable behind it when the host accepts one.
function resolveInviteFollowUpActions(
  canScanQr: boolean,
  acceptsPassword: boolean,
): InviteFollowUpActions {
  const password: HostRefusalAction = { kind: "enter_password" };
  if (canScanQr) {
    return {
      secondaryAction: { kind: "pair_link" },
      ...(acceptsPassword ? { tertiaryAction: password } : {}),
    };
  }
  return acceptsPassword ? { secondaryAction: password } : {};
}

// A password-first refusal already reads as password entry, host message included.
function resolvePasswordEntryRefusal(
  options: ResolveHostRefusalOptions,
): HostRefusalPresentation | null {
  const { rejection, t, supportedCredentials = SUPPORTED_CREDENTIAL_KINDS } = options;
  if (
    !canRecoverWithPassword(rejection, supportedCredentials) ||
    isPasswordRefusal(rejection, supportedCredentials)
  ) {
    return null;
  }
  const reason =
    rejection.reason === "incorrect_password" ? "incorrect_password" : "password_required";
  return resolveKnownHostRefusal(reason, t, options.canUpdateApp ?? false);
}

export function resolveHostRefusal(options: ResolveHostRefusalOptions): HostRefusalPresentation {
  const {
    rejection,
    hostName,
    t,
    supportedCredentials = SUPPORTED_CREDENTIAL_KINDS,
    canUpdateApp = false,
    canScanQr = false,
  } = options;

  const passwordEntry = options.passwordEntry ? resolvePasswordEntryRefusal(options) : null;
  if (passwordEntry) return passwordEntry;

  const known = resolveKnownHostRefusal(rejection.reason, t, canUpdateApp);
  if (known) return known;

  const supportedSet = new Set<string>(supportedCredentials);
  const supportedAccepts = rejection.accepts.filter((kind) => supportedSet.has(kind));

  const inviteRefusal = resolveInviteRefusalCopy(rejection, hostName, supportedCredentials, t);
  if (inviteRefusal) {
    const followUps = resolveInviteFollowUpActions(
      canScanQr,
      supportedAccepts.includes("password"),
    );
    return {
      title: inviteRefusal.title,
      description: inviteRefusal.description,
      hostMessage: null,
      shortStatus: inviteRefusal.shortStatus,
      primaryAction: canScanQr ? { kind: "scan_qr" } : { kind: "pair_link" },
      ...followUps,
    };
  }
  // auth_required is a known reason: the host's text never reaches the screen.
  const hostMessage =
    rejection.message && rejection.reason !== "auth_required"
      ? t("hostRefusal.messageFromHost", { hostName, message: rejection.message })
      : null;

  if (acceptsSupportedInvite(rejection, supportedCredentials)) {
    const primaryAction: HostRefusalAction = canScanQr
      ? { kind: "scan_qr" }
      : { kind: "pair_link" };
    const followUps = resolveInviteFollowUpActions(
      canScanQr,
      supportedAccepts.includes("password"),
    );
    return {
      title: t("hostRefusal.pairingRequired.title"),
      description: hostMessage ? null : t("hostRefusal.pairingRequired.description"),
      hostMessage,
      shortStatus: t("hostRefusal.shortStatus.pairingRequired"),
      primaryAction,
      ...followUps,
    };
  }

  if (supportedAccepts.includes("password")) {
    return {
      title: t("hostRefusal.passwordRequired.title"),
      description: hostMessage ? null : t("hostRefusal.passwordRequired.description"),
      hostMessage,
      shortStatus: t("hostRefusal.shortStatus.passwordRequired"),
      primaryAction: { kind: "enter_password" },
    };
  }

  if (rejection.accepts.length > 0 && supportedAccepts.length === 0) {
    return {
      title: t("hostRefusal.updateRequired.title"),
      description: t("hostRefusal.updateRequired.unsupportedAuthDescription"),
      hostMessage,
      shortStatus: t("hostRefusal.shortStatus.updateRequired"),
      primaryAction: canUpdateApp ? { kind: "update_app" } : { kind: "retry" },
    };
  }

  return {
    title: t("hostRefusal.refusedByHost.title", { hostName }),
    description: hostMessage ? null : t("hostRefusal.refusedByHost.description"),
    hostMessage,
    shortStatus: t("hostRefusal.shortStatus.refused"),
    primaryAction: { kind: "retry" },
  };
}

export function getHostRefusalActionLabel(action: HostRefusalAction, t: TFunction): string {
  switch (action.kind) {
    case "enter_password":
      return t("hostRefusal.actions.enterPassword");
    case "pair_link":
      return t("hostRefusal.actions.pairLink");
    case "scan_qr":
      return t("hostRefusal.actions.scanQr");
    case "update_app":
      return t("hostRefusal.actions.checkForUpdates");
    case "retry":
      return t("common.actions.retry");
  }
}
