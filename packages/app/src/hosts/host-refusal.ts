import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import type { TFunction } from "i18next";

export const SUPPORTED_CREDENTIAL_KINDS = ["password"] as const;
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
}

export interface ResolveHostRefusalOptions {
  readonly rejection: DaemonHelloRejection;
  readonly hostName: string;
  readonly t: TFunction;
  readonly supportedCredentials?: readonly string[];
  readonly canUpdateApp?: boolean;
  readonly canScanQr?: boolean;
}

export function isPasswordRefusal(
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

function resolveInviteSecondaryAction(
  canScanQr: boolean,
  acceptsPassword: boolean,
): HostRefusalAction | undefined {
  if (canScanQr) return { kind: "pair_link" };
  if (acceptsPassword) return { kind: "enter_password" };
  return undefined;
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

  const known = resolveKnownHostRefusal(rejection.reason, t, canUpdateApp);
  if (known) return known;

  const supportedSet = new Set<string>(supportedCredentials);
  const supportedAccepts = rejection.accepts.filter((kind) => supportedSet.has(kind));
  const hostMessage = rejection.message
    ? t("hostRefusal.messageFromHost", { hostName, message: rejection.message })
    : null;

  if (supportedAccepts.includes("invite")) {
    const primaryAction: HostRefusalAction = canScanQr
      ? { kind: "scan_qr" }
      : { kind: "pair_link" };
    const secondaryAction = resolveInviteSecondaryAction(
      canScanQr,
      supportedAccepts.includes("password"),
    );
    return {
      title: t("hostRefusal.pairingRequired.title"),
      description: hostMessage ? null : t("hostRefusal.pairingRequired.description"),
      hostMessage,
      shortStatus: t("hostRefusal.shortStatus.pairingRequired"),
      primaryAction,
      ...(secondaryAction ? { secondaryAction } : {}),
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
