import type { AccessPolicy } from "@getpaseo/protocol/access";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import {
  describeSignIn,
  findOpenRoutes,
  signInRulesOf,
  type SignInStatus,
} from "@getpaseo/protocol/sign-in-status";
import { buildAccessImpact, enablingClosesRelay, type AccessImpact } from "./access/access-impact";
import type { LiveClients } from "./live-clients";

export type PasswordChange = "set" | "change" | "remove";

/** What the app knows about a host that decides what a change to its password does. */
export interface PasswordHost {
  /** This device is on the host machine, so the host never asks it for the password. */
  isLocalCredential: boolean;
  clients: LiveClients;
  /** `null` on a host without accounts, which has no invites and no access control. */
  accounts: PasswordHostAccounts | null;
}

export interface PasswordHostAccounts {
  /** Without it, a password turns access control on, and removing the password leaves it on. */
  independentHostPassword: boolean;
  /** `null` until the host has said. */
  policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth"> | null;
  accountLabel: string | null;
  /** This device's saved sign-in. `null` is none, `undefined` a host that does not say. */
  currentCredentialId: string | null | undefined;
}

export type PasswordChangeSentence =
  | "set"
  | "set_holds_access_control"
  | "change"
  | "change_keeps_signed_in_devices"
  | "remove_signs_in"
  | "remove_signs_out"
  | "remove_signs_out_and_in"
  | "remove_keeps_access_control"
  | "remove_keeps_access_control_and_signs_in";

/** What a password change does on this host, as the sheet says it before the change is made. */
export interface PasswordChangeEffects {
  sentence: PasswordChangeSentence | null;
  /** Who this device signs in as, for the sentences that say it does. */
  accountName: string | null;
  warning: "relay_stays_invite_only" | "opens_host" | null;
  /** Who setting a password cuts off. */
  impact: AccessImpact | null;
  /** What a new device needs once the password is gone. */
  signInAfter: SignInStatus | null;
}

const NO_EFFECTS: PasswordChangeEffects = {
  sentence: null,
  accountName: null,
  warning: null,
  impact: null,
  signInAfter: null,
};

export function describePasswordChange(
  change: PasswordChange,
  host: PasswordHost,
): PasswordChangeEffects {
  switch (change) {
    case "set":
      return describeSet(host);
    case "change":
      return { ...NO_EFFECTS, sentence: changeSentence(host.accounts) };
    case "remove":
      return host.accounts
        ? describeRemoval(host, host.accounts)
        : { ...NO_EFFECTS, warning: "opens_host" };
  }
}

function describeSet({ accounts, clients }: PasswordHost): PasswordChangeEffects {
  const turnsAccessControlOn = accounts !== null && !accounts.independentHostPassword;
  const closesRelay =
    turnsAccessControlOn && accounts.policy !== null && enablingClosesRelay(accounts.policy);
  return {
    ...NO_EFFECTS,
    sentence: turnsAccessControlOn ? "set_holds_access_control" : "set",
    warning: closesRelay ? "relay_stays_invite_only" : null,
    impact: buildAccessImpact(clients),
  };
}

// COMPAT(independentHostPassword): added in v0.23.0, remove gate after 2027-06-25. An older host
// with accounts saves a sign-in for a device that uses the password, so that device stays in.
function changeSentence(accounts: PasswordHostAccounts | null): PasswordChangeSentence {
  return accounts && !accounts.independentHostPassword
    ? "change_keeps_signed_in_devices"
    : "change";
}

function describeRemoval(
  host: PasswordHost,
  accounts: PasswordHostAccounts,
): PasswordChangeEffects {
  const accountName = removalSignsInAs(host, accounts);
  return {
    ...NO_EFFECTS,
    sentence: removalSentence(accounts, accountName !== null),
    accountName,
    signInAfter: accounts.policy ? describeSignIn(signInRulesOf(accounts.policy, false)) : null,
  };
}

function removalSentence(
  accounts: PasswordHostAccounts,
  signsIn: boolean,
): PasswordChangeSentence | null {
  if (!accounts.independentHostPassword) {
    return signsIn ? "remove_keeps_access_control_and_signs_in" : "remove_keeps_access_control";
  }
  if (accounts.policy?.mode === "protected") {
    return signsIn ? "remove_signs_out_and_in" : "remove_signs_out";
  }
  return signsIn ? "remove_signs_in" : null;
}

/**
 * The account this device signs in to when the password goes, or `null` when it does not. The host
 * saves a sign-in for a device that only the password let in, if any route will need an invite.
 * Worked out from what is known before the change, so a change that fails has nothing to take back.
 */
function removalSignsInAs(
  { isLocalCredential, clients }: PasswordHost,
  { policy, currentCredentialId, accountLabel }: PasswordHostAccounts,
): string | null {
  if (!policy || isLocalCredential || currentCredentialId !== null) return null;
  if (findOpenRoutes(signInRulesOf(policy, false)).relay) return null;
  if (clients.status !== "ready") return null;
  const current = clients.sessions.find((session) => session.isCurrentSession);
  return current && restsOnPassword(current) ? accountLabel : null;
}

/**
 * How a session got in when it has only the password to rest on. `unprotected` came in before there
 * was one. Any other way in is not claimed to sign this device in.
 */
const RESTS_ON_PASSWORD = new Set(["password", "header_bearer", "unprotected"]);

function restsOnPassword({ authMethod }: DaemonSessionSummary): boolean {
  return typeof authMethod === "string" && RESTS_ON_PASSWORD.has(authMethod);
}
