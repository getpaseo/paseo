import type { AccessPolicy } from "@getpaseo/protocol/access";
import {
  describeSignIn,
  findOpenRoutes,
  signInRulesOf,
  type SignInStatus,
} from "@getpaseo/protocol/sign-in-status";
import { buildAccessImpact, type AccessImpact } from "./access/access-impact";
import { signsInAs } from "./access/this-device-sign-in";
import type { LiveClients } from "./live-clients";

export type PasswordChange = "set" | "change" | "remove";

/** What the app knows about a host that decides what a change to its password does. */
export interface PasswordHost {
  /** This device is on the host machine, so the host never asks it for the password. */
  isLocalCredential: boolean;
  /** Every connection, command line and MCP included. */
  clients: LiveClients;
  /** `null` on a host without accounts, which has no invites and no access control. */
  accounts: PasswordHostAccounts | null;
}

export interface PasswordHostAccounts {
  /** Without it, a password turns access control on, and removing the password leaves it on. */
  independentHostPassword: boolean;
  /** `null` until the host has said. */
  policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth"> | null;
  /** Whether `policy` came from the host's current live connection. */
  policyCurrent: boolean;
  accountLabel: string | null;
  /** This device's saved sign-in. `null` is none, `undefined` a host that does not say. */
  currentCredentialId: string | null | undefined;
}

export type PasswordChangeSentence =
  | "set"
  | "set_holds_access_control"
  | "change"
  | "change_keeps_signed_in_devices"
  | "remove_signs_out"
  | "remove_signs_out_and_in"
  | "remove_signs_out_relay"
  | "remove_signs_out_relay_and_in"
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
    turnsAccessControlOn &&
    accounts.policy !== null &&
    findOpenRoutes(signInRulesOf(accounts.policy, false)).relay;
  return {
    ...NO_EFFECTS,
    sentence: turnsAccessControlOn ? "set_holds_access_control" : "set",
    warning: closesRelay ? "relay_stays_invite_only" : null,
    impact: buildAccessImpact(clients, "host_password"),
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
  { isLocalCredential, clients }: PasswordHost,
  { independentHostPassword, policy, currentCredentialId, accountLabel }: PasswordHostAccounts,
): PasswordChangeEffects {
  const rules = policy && signInRulesOf(policy, false);
  const open = rules && findOpenRoutes(rules);
  // Removing the password signs this device in if any route will need an invite.
  const accountName =
    open && !open.relay
      ? signsInAs({ isLocalCredential, currentCredentialId, accountLabel, clients })
      : null;
  const signsIn = accountName !== null;
  return {
    ...NO_EFFECTS,
    sentence: independentHostPassword
      ? removalSentence(open, signsIn)
      : coupledRemovalSentence(signsIn),
    accountName,
    signInAfter: rules && describeSignIn(rules),
  };
}

/** Names who loses access: those using the password on a route that needs an invite without it. */
function removalSentence(
  open: { direct: boolean; relay: boolean } | null,
  signsIn: boolean,
): PasswordChangeSentence | null {
  if (!open || open.relay) return null;
  if (open.direct) return signsIn ? "remove_signs_out_relay_and_in" : "remove_signs_out_relay";
  return signsIn ? "remove_signs_out_and_in" : "remove_signs_out";
}

// COMPAT(independentHostPassword): added in v0.23.0, remove gate after 2027-06-25. An older host
// keeps access control on when the password goes.
function coupledRemovalSentence(signsIn: boolean): PasswordChangeSentence {
  return signsIn ? "remove_keeps_access_control_and_signs_in" : "remove_keeps_access_control";
}
