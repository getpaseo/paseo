import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import { parseHelloRejectedAction } from "@getpaseo/protocol/access";
import type { TFunction } from "i18next";

export const SUPPORTED_CREDENTIAL_KINDS = ["password", "device_auth", "invite"] as const;
export type SupportedCredentialKind = (typeof SUPPORTED_CREDENTIAL_KINDS)[number];

export type HostRefusalAction =
  | { kind: "enter_password" }
  | { kind: "pair_link" }
  | { kind: "scan_qr" }
  | { kind: "update_app" }
  | { kind: "open_url"; url: string; label?: string }
  | { kind: "retry" };

export interface HostRefusalPresentation {
  readonly title: string;
  readonly description: string | null;
  readonly hostMessage: string | null;
  readonly shortStatus: string;
  readonly primaryAction: HostRefusalAction;
  /** Further ways forward, best first. A phone offers scan, paste, then the password. */
  readonly secondaryActions: readonly HostRefusalAction[];
}

export interface ResolveHostRefusalOptions {
  readonly rejection: DaemonHelloRejection;
  readonly hostName: string;
  readonly t: TFunction;
  readonly supportedCredentials?: readonly string[];
  readonly canUpdateApp?: boolean;
  readonly canScanQr?: boolean;
  /**
   * The user asked for the password form. It takes the refusal's first step only while the refusal
   * still accepts a password, so a form the host cannot satisfy never hides the invite recovery.
   */
  readonly passwordRequested?: boolean;
}

// What the refusal asks the user to do first.
type RefusalLead = "password" | "invite" | "update" | "refused";

// How each reason the app knows leads. Known reasons render only client copy, never the host's
// message. A reason missing here is unknown and leads by what the host accepts.
type KnownReasonKind =
  | "password" // a password is the fix
  | "update" // this app version cannot connect
  | "identity" // the host knows this device or invite and refuses it
  | "auth_required"; // the host wants a credential: an invite if it takes one, else by what it accepts

const KNOWN_REASONS: ReadonlyMap<string, KnownReasonKind> = new Map([
  ["password_required", "password"],
  ["incorrect_password", "password"],
  ["incompatible_protocol", "update"],
  ["account_revoked", "identity"],
  ["invalid_credential", "identity"],
  ["credential_revoked", "identity"],
  ["invite_expired", "identity"],
  ["invalid_invite", "identity"],
  ["invite_used", "identity"],
  ["auth_required", "auth_required"],
]);

const INVITE_CREDENTIAL_KINDS = ["invite", "device_auth"] as const;

interface RejectionFacts {
  readonly acceptsPassword: boolean;
  readonly acceptsInvite: boolean;
  readonly appTakesInvites: boolean;
  readonly acceptsUnsupportedOnly: boolean;
}

function readFacts(
  rejection: DaemonHelloRejection,
  supportedCredentials: readonly string[],
): RejectionFacts {
  const supportedAccepts = rejection.accepts.filter((kind) => supportedCredentials.includes(kind));
  return {
    acceptsPassword: supportedAccepts.includes("password"),
    acceptsInvite: INVITE_CREDENTIAL_KINDS.some((kind) => supportedAccepts.includes(kind)),
    appTakesInvites: INVITE_CREDENTIAL_KINDS.some((kind) => supportedCredentials.includes(kind)),
    acceptsUnsupportedOnly: rejection.accepts.length > 0 && supportedAccepts.length === 0,
  };
}

function leadFromAccepts(facts: RejectionFacts): RefusalLead {
  if (facts.acceptsInvite) return "invite";
  if (facts.acceptsPassword) return "password";
  return facts.acceptsUnsupportedOnly ? "update" : "refused";
}

function resolveLead(
  rejection: DaemonHelloRejection,
  supportedCredentials: readonly string[],
): RefusalLead {
  const facts = readFacts(rejection, supportedCredentials);
  switch (KNOWN_REASONS.get(rejection.reason)) {
    case "password":
      return canRecoverWithPassword(rejection, supportedCredentials) ? "password" : "update";
    case "update":
      return "update";
    case "identity":
      if (facts.appTakesInvites) return "invite";
      return facts.acceptsPassword ? "password" : "update";
    case "auth_required":
    case undefined:
      return leadFromAccepts(facts);
  }
}

/**
 * Whether entering a password is one way past this refusal. A host can offer it next to an
 * invite, so callers keep the password form reachable wherever the refusal is shown.
 */
export function canRecoverWithPassword(
  rejection: DaemonHelloRejection,
  supportedCredentials: readonly string[] = SUPPORTED_CREDENTIAL_KINDS,
): boolean {
  if (!supportedCredentials.includes("password")) return false;
  if (KNOWN_REASONS.get(rejection.reason) === "update") return false;
  return (
    KNOWN_REASONS.get(rejection.reason) === "password" || rejection.accepts.includes("password")
  );
}

/** Whether the password form is the first step, rather than an invite with a password beside it. */
export function isPasswordRefusal(
  rejection: DaemonHelloRejection,
  supportedCredentials: readonly string[] = SUPPORTED_CREDENTIAL_KINDS,
): boolean {
  return resolveLead(rejection, supportedCredentials) === "password";
}

interface LeadCopy {
  readonly title: string;
  readonly description: string;
  readonly shortStatus: string;
}

function passwordCopy(rejection: DaemonHelloRejection, t: TFunction): LeadCopy {
  const shortStatus = t("hostRefusal.shortStatus.passwordRequired");
  if (rejection.reason === "incorrect_password") {
    return {
      title: t("hostRefusal.incorrectPassword.title"),
      description: t("hostRefusal.incorrectPassword.description"),
      shortStatus,
    };
  }
  return {
    title: t("hostRefusal.passwordRequired.title"),
    description: t("hostRefusal.passwordRequired.description"),
    shortStatus,
  };
}

function updateCopy(rejection: DaemonHelloRejection, t: TFunction): LeadCopy {
  return {
    title: t("hostRefusal.updateRequired.title"),
    description:
      rejection.reason === "incompatible_protocol"
        ? t("hostRefusal.updateRequired.incompatibleDescription")
        : t("hostRefusal.updateRequired.unsupportedAuthDescription"),
    shortStatus: t("hostRefusal.shortStatus.updateRequired"),
  };
}

function inviteCopy(rejection: DaemonHelloRejection, hostName: string, t: TFunction): LeadCopy {
  const inviteRequired = t("hostRefusal.shortStatus.inviteRequired");
  switch (rejection.reason) {
    case "account_revoked":
      return {
        title: t("hostRefusal.accessRevoked.title"),
        description: t("hostRefusal.accessRevoked.description"),
        shortStatus: t("hostRefusal.shortStatus.accessRevoked"),
      };
    case "credential_revoked":
      return {
        title: t("hostRefusal.deviceRevoked.title"),
        description: t("hostRefusal.deviceRevoked.description", { hostName }),
        shortStatus: t("hostRefusal.shortStatus.accessRevoked"),
      };
    case "invalid_credential":
      return {
        title: t("hostRefusal.deviceNotVerified.title"),
        description: t("hostRefusal.deviceNotVerified.description", { hostName }),
        shortStatus: inviteRequired,
      };
    case "invite_used":
      return {
        title: t("hostRefusal.inviteUsed.title"),
        description: t("hostRefusal.inviteUsed.description"),
        shortStatus: inviteRequired,
      };
    case "invite_expired":
      return {
        title: t("hostRefusal.inviteExpired.title"),
        description: t("hostRefusal.inviteExpired.description"),
        shortStatus: inviteRequired,
      };
    case "invalid_invite":
      return {
        title: t("hostRefusal.invalidInvite.title"),
        description: t("hostRefusal.invalidInvite.description"),
        shortStatus: inviteRequired,
      };
    case "auth_required":
      return {
        title: t("hostRefusal.inviteRequired.title"),
        description: t("hostRefusal.inviteRequired.description", { hostName }),
        shortStatus: inviteRequired,
      };
    default:
      return {
        title: t("hostRefusal.pairingRequired.title"),
        description: t("hostRefusal.pairingRequired.description"),
        shortStatus: t("hostRefusal.shortStatus.pairingRequired"),
      };
  }
}

function refusedCopy(hostName: string, t: TFunction): LeadCopy {
  return {
    title: t("hostRefusal.refusedByHost.title", { hostName }),
    description: t("hostRefusal.refusedByHost.description", { hostName }),
    shortStatus: t("hostRefusal.shortStatus.refused"),
  };
}

function resolveCopy(
  lead: RefusalLead,
  rejection: DaemonHelloRejection,
  hostName: string,
  t: TFunction,
): LeadCopy {
  switch (lead) {
    case "password":
      return passwordCopy(rejection, t);
    case "update":
      return updateCopy(rejection, t);
    case "invite":
      return inviteCopy(rejection, hostName, t);
    case "refused":
      return refusedCopy(hostName, t);
  }
}

interface LeadActions {
  readonly primaryAction: HostRefusalAction;
  readonly secondaryActions: readonly HostRefusalAction[];
}

// Scan or paste leads. Entering the password stays reachable behind it when the host accepts one.
function inviteActions(canScanQr: boolean, acceptsPassword: boolean): LeadActions {
  const password: HostRefusalAction[] = acceptsPassword ? [{ kind: "enter_password" }] : [];
  if (canScanQr) {
    return {
      primaryAction: { kind: "scan_qr" },
      secondaryActions: [{ kind: "pair_link" }, ...password],
    };
  }
  return { primaryAction: { kind: "pair_link" }, secondaryActions: password };
}

// Password leads, and invite redemption stays reachable beside it so an invited person whose saved
// sign-in was removed on a password host can redeem a fresh invite without knowing the password.
function passwordActions(appTakesInvites: boolean, canScanQr: boolean): LeadActions {
  if (!appTakesInvites) {
    return { primaryAction: { kind: "enter_password" }, secondaryActions: [] };
  }
  const secondaryActions: HostRefusalAction[] = canScanQr
    ? [{ kind: "scan_qr" }, { kind: "pair_link" }]
    : [{ kind: "pair_link" }];
  return { primaryAction: { kind: "enter_password" }, secondaryActions };
}

// Retry dials again with the same credentials, so it is offered only when something else can change
// the answer: the host (a refusal that names no way in, or a version mismatch this app cannot update
// away) or a sign-in page the refusal links to. A refusal fixed by a password or an invite,
// revocation included, never offers it.
function resolveActions(
  lead: RefusalLead,
  facts: RejectionFacts,
  options: { canUpdateApp: boolean; canScanQr: boolean },
): LeadActions {
  switch (lead) {
    case "password":
      return passwordActions(facts.appTakesInvites, options.canScanQr);
    case "invite":
      return inviteActions(options.canScanQr, facts.acceptsPassword);
    case "update":
      return {
        primaryAction: options.canUpdateApp ? { kind: "update_app" } : { kind: "retry" },
        secondaryActions: [],
      };
    case "refused":
      return { primaryAction: { kind: "retry" }, secondaryActions: [] };
  }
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

  const facts = readFacts(rejection, supportedCredentials);
  const ownLead = resolveLead(rejection, supportedCredentials);
  // The password form is open on a refusal that leads elsewhere, so it reads as password entry.
  const showsPasswordEntry =
    options.passwordRequested === true &&
    ownLead !== "password" &&
    canRecoverWithPassword(rejection, supportedCredentials);
  const lead = showsPasswordEntry ? "password" : ownLead;

  const safeOpenUrlAction = parseHelloRejectedAction(rejection.action);
  // A reason the app knows renders only trusted client copy unless a valid open_url plugin refusal carries a message.
  const isKnownReason = KNOWN_REASONS.has(rejection.reason);
  const hostMessage =
    (!isKnownReason || safeOpenUrlAction?.type === "open_url") &&
    !showsPasswordEntry &&
    rejection.message
      ? t("hostRefusal.messageFromHost", { hostName, message: rejection.message })
      : null;
  const copy = resolveCopy(
    lead,
    showsPasswordEntry ? { ...rejection, reason: "password_required" } : rejection,
    hostName,
    t,
  );

  const base = {
    title: copy.title,
    // The host's message stands in for the description, except where the app must explain the update.
    description: hostMessage && lead !== "update" ? null : copy.description,
    hostMessage,
    shortStatus: copy.shortStatus,
  };
  if (safeOpenUrlAction?.type === "open_url" && !showsPasswordEntry) {
    return {
      ...base,
      primaryAction: {
        kind: "open_url",
        url: safeOpenUrlAction.url,
        ...(safeOpenUrlAction.label !== undefined ? { label: safeOpenUrlAction.label } : {}),
      },
      secondaryActions: [{ kind: "retry" }],
    };
  }

  return { ...base, ...resolveActions(lead, facts, { canUpdateApp, canScanQr }) };
}

/** Why a password sign-in was refused, as the line under the password field. */
export function describePasswordRejection(
  options: Pick<ResolveHostRefusalOptions, "rejection" | "hostName" | "t">,
): string {
  const refusal = resolveHostRefusal(options);
  return refusal.hostMessage ?? refusal.title;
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
    case "open_url":
      return action.label?.trim() || t("hostRefusal.actions.openSignIn");
    case "retry":
      return t("common.actions.retry");
  }
}
