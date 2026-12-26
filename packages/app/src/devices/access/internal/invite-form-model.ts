import type { AccessAccountsSnapshot } from "@getpaseo/client";
import {
  ACCESS_PERMISSION_PRESETS,
  type AccessInvitationRequest,
  type AccessInvitationSummary,
  type AccessPermissionPreset,
} from "@getpaseo/protocol/access";
import { composeInviteLinks, type DirectEndpoint } from "@getpaseo/protocol/invite-links";
import {
  followInvite,
  UNLISTED_INVITE,
  type InviteEnding,
  type InviteProgress,
} from "./invite-progress";
import { describeInviteExpiry, type InviteExpiry } from "./model";
import { findOpenRoutes, type SignInRules } from "@getpaseo/protocol/sign-in-status";
import { isDaemonConnectionLostError } from "@/utils/daemon-connection-error";
import { toErrorMessage } from "@/utils/error-messages";

/**
 * The `+ Pair or invite` form: who the invite is for, how they reach this host, the link that
 * comes back and what became of it. Plain data and commands with no React, so the whole flow is
 * testable with a fake `createInvitation`. See docs/forms.md.
 */

export type InviteAudience = "self" | "other";
export type InviteRole = AccessPermissionPreset;
export type InviteConnection = "relay" | "direct" | "tailscale";
export type InviteNameError = "required" | "tooLong";
export type InviteStatus = "live" | InviteEnding;

/** Short on purpose: the link is a credential that goes through a chat or a QR code. */
export const INVITE_EXPIRES_IN_MS = 10 * 60_000;
/** The daemon refuses a longer account label. */
export const MAX_NAME_LENGTH = 128;
const CONNECTION_ORDER: readonly InviteConnection[] = ["relay", "direct", "tailscale"];

export interface InviteEndpoints {
  /**
   * False while the host is away, or has come back and not yet answered again. The form still
   * shows its earlier answers and makes no invite from them.
   */
  current: boolean;
  /** What a device without an invite needs. Null when the host would not say; no warning is shown then. */
  signInRules: SignInRules | null;
  /** The relay pairing URL, when relay is on. */
  relayPairingUrl: string | null;
  /** Relay is off and the caller may turn it on. */
  canEnableRelay: boolean;
  /** Every TCP address the host listens on except Tailscale's, best first. */
  directEndpoints: DirectEndpoint[];
  /** The host's address on the tailnet, when Tailscale is on. */
  tailscaleEndpoint: DirectEndpoint | null;
}

export interface InviteTargetAccount {
  id: string;
  label: string;
  /** What the account may do, which a new device on it inherits. */
  role: InviteRole;
}

export interface InviteFormSeed {
  /** The signed-in account, which `My device` adds a device to. Null until the host says. */
  currentAccountId: string | null;
  /** Set when the form opens from `Add device` on a shared account. */
  targetAccount: InviteTargetAccount | null;
  /** Null until the host answers. */
  endpoints: InviteEndpoints | null;
}

export interface InviteFormDeps {
  createInvitation(
    request: AccessInvitationRequest,
  ): Promise<{ token: string; invitation: AccessInvitationSummary }>;
  now?(): number;
}

/** Why no invite came back. A failure without a message of its own is worded by the view. */
export type InviteSubmitError =
  | { kind: "failed"; message: string }
  | { kind: "connectionLost" }
  | { kind: "noLink" };

interface InviteFormFields {
  /** Waiting for the host to say how it can be reached, or who is signed in. */
  loading: boolean;
  audience: InviteAudience;
  name: string;
  role: InviteRole;
  /** The connection the invite goes over; null when none is chosen. */
  connection: InviteConnection | null;
  /** Connections that exist on the host, in display order. */
  connections: InviteConnection[];
  /** The connection shown to the user went away. None is chosen until they pick another. */
  connectionLost: InviteConnection | null;
  /** Relay is the chosen connection, but the host has it turned off. */
  relayIsOff: boolean;
  showAudience: boolean;
  showNameAndRole: boolean;
  /** Who the invite is for, or null for the signed-in account's own device. */
  recipient: string | null;
  nameError: InviteNameError | null;
  submitError: InviteSubmitError | null;
  /**
   * A collaborator link is going over a route that also lets an uninvited device in as owner, so
   * the role limits nothing until access control is on.
   */
  openRouteWarning: boolean;
  canSubmit: boolean;
}

/** The share step always has its link and the time left; the other steps have neither. */
export type InviteFormState =
  | (InviteFormFields & { step: "form" | "creating" })
  | (InviteFormFields & {
      step: "share";
      link: string;
      /** Whether the recipient opens the link or pastes it into Add host. */
      linkKind: InviteLinkKind;
      /** Time left, counted from the clock as of the last `refresh`. */
      expiry: InviteExpiry;
      /** Anything but `live` means the link can no longer be used. */
      status: InviteStatus;
    });

export interface InviteFormModel {
  getState(): InviteFormState;
  subscribe(listener: () => void): () => void;
  /** Null when the host stops saying; the form goes back to loading. */
  applyCurrentAccount(accountId: string | null): void;
  applyEndpoints(endpoints: InviteEndpoints | null): void;
  /** The host's accounts directory, each time it arrives. It tells what became of the invite. */
  applyDirectory(directory: AccessAccountsSnapshot): void;
  setAudience(audience: InviteAudience): void;
  setName(name: string): void;
  setRole(role: InviteRole): void;
  setConnection(connection: InviteConnection): void;
  /** Creates the invite and moves to the share step. A failure stays on the form. */
  submit(): Promise<void>;
  /** Re-reads the clock. Listeners hear about it only when the time left or `status` changed. */
  refresh(): void;
  /** Leaves the share step for a fresh invite, to the same person unless they already joined. */
  startOver(): void;
}

/** What the form said when it was submitted. The creating and share steps describe this. */
interface Submitted {
  audience: InviteAudience;
  name: string;
  role: InviteRole;
  connection: InviteConnection;
  recipient: string | null;
}

/** Where the form is. Each step carries what only it has. */
type Phase =
  | { step: "form" }
  | { step: "creating"; submitted: Submitted }
  | {
      step: "share";
      submitted: Submitted;
      link: ShareableLink;
      expiresAtMs: number;
      invitation: AccessInvitationSummary;
      progress: InviteProgress;
    };

interface Inputs {
  audience: InviteAudience;
  name: string;
  role: InviteRole;
  connectionChoice: InviteConnection | null;
  /** The connection the form last showed as chosen, so its disappearance is not silent. */
  shownConnection: InviteConnection | null;
  currentAccountId: string | null;
  endpoints: InviteEndpoints | null;
  /** The last directory to arrive; it can list a new invite before the create request answers. */
  directory: AccessAccountsSnapshot | null;
  phase: Phase;
  nameError: InviteNameError | null;
  submitError: InviteSubmitError | null;
}

/**
 * How the recipient uses a link: `open` is a web link that opens Paseo already paired, `paste` is a
 * host address that only Add host understands.
 */
export type InviteLinkKind = "open" | "paste";

interface ShareableLink {
  url: string;
  kind: InviteLinkKind;
}

type Links = Record<InviteConnection, ShareableLink | undefined>;

/**
 * The links the host can offer over each connection, composed by the one shared composer so what
 * makes an address shareable (a loopback or unspecified host is not) is decided in one place.
 */
function linksFor(token: string, endpoints: InviteEndpoints): Links {
  const compose = (relayPairingUrl: string | null, directEndpoint: DirectEndpoint | null) =>
    composeInviteLinks({ token, relayPairingUrl, directEndpoint });
  const relay = compose(endpoints.relayPairingUrl, null);
  const firstDirect = endpoints.directEndpoints
    .map((endpoint) => compose(null, endpoint).direct)
    .find((link) => link !== undefined);
  const paste = (url: string | undefined): ShareableLink | undefined =>
    url === undefined ? undefined : { url, kind: "paste" };
  return {
    relay: relay.app === undefined ? undefined : { url: relay.app, kind: "open" },
    direct: paste(firstDirect),
    tailscale: paste(compose(null, endpoints.tailscaleEndpoint).direct),
  };
}

interface Connections {
  /** Every connection worth showing, in display order. */
  offered: InviteConnection[];
  /** The ones that can hand out a link right now. Relay that is off is offered but not ready. */
  ready: InviteConnection[];
}

function availableConnections(endpoints: InviteEndpoints | null): Connections {
  if (endpoints === null) return { offered: [], ready: [] };
  // Which links exist does not depend on the token, so a placeholder tells which connections work.
  const links = linksFor("probe", endpoints);
  const ready = CONNECTION_ORDER.filter((connection) => links[connection] !== undefined);
  const offered = CONNECTION_ORDER.filter(
    (connection) =>
      ready.includes(connection) || (connection === "relay" && endpoints.canEnableRelay),
  );
  return { offered, ready };
}

/**
 * Whether a collaborator invite goes over a connection that also admits a device with no invite
 * as an owner, so its role limits nothing.
 */
function letsUninvitedIn(
  rules: SignInRules | null,
  connection: InviteConnection | null,
  isCollaboratorInvite: boolean,
): boolean {
  if (!isCollaboratorInvite || connection === null || rules === null) return false;
  const open = findOpenRoutes(rules);
  return connection === "relay" ? open.relay : open.direct;
}

/** The role the link's holder ends up with: the account's own, or the one picked for a new one. */
function recipientRole(
  targetAccount: InviteTargetAccount | null,
  asksWho: boolean,
  pickedRole: InviteRole,
): InviteRole | null {
  if (targetAccount) return targetAccount.role;
  return asksWho ? pickedRole : null;
}

function validateName(name: string): InviteNameError | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return "required";
  if (trimmed.length > MAX_NAME_LENGTH) return "tooLong";
  return null;
}

/** Endpoints are plain data built in a fixed order, so the same answer serializes the same. */
function sameEndpoints(a: InviteEndpoints | null, b: InviteEndpoints | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameExpiry(a: InviteExpiry, b: InviteExpiry): boolean {
  return a.unit === b.unit && a.count === b.count;
}

export function openInviteForm(seed: InviteFormSeed, deps: InviteFormDeps): InviteFormModel {
  const now = deps.now ?? Date.now;
  const listeners = new Set<() => void>();
  const { targetAccount } = seed;
  let inputs: Inputs = {
    audience: "self",
    name: "",
    role: "collaborator",
    connectionChoice: null,
    shownConnection: null,
    currentAccountId: seed.currentAccountId,
    endpoints: seed.endpoints,
    directory: null,
    phase: { step: "form" },
    nameError: null,
    submitError: null,
  };

  /**
   * The chosen connection if it is still offered. One that was shown and is gone leaves nothing
   * chosen, so the invite never goes out over a connection the user did not pick. With nothing
   * shown yet: a ready connection, else relay waiting to be turned on.
   */
  function resolveConnection(
    current: Inputs,
    { offered, ready }: Connections,
  ): { connection: InviteConnection | null; lost: InviteConnection | null } {
    if (current.connectionChoice && offered.includes(current.connectionChoice)) {
      return { connection: current.connectionChoice, lost: null };
    }
    const shown = current.shownConnection;
    if (shown !== null && !offered.includes(shown) && offered.length > 0) {
      return { connection: null, lost: shown };
    }
    return { connection: ready[0] ?? offered[0] ?? null, lost: null };
  }

  function recipientOf(audience: InviteAudience, name: string): string | null {
    if (targetAccount) return targetAccount.label;
    return audience === "other" ? name.trim() || null : null;
  }

  function deriveFields(current: Inputs): InviteFormFields {
    const available = availableConnections(current.endpoints);
    const { phase } = current;
    const submitted = phase.step === "form" ? null : phase.submitted;
    const resolved = submitted
      ? { connection: submitted.connection, lost: null }
      : resolveConnection(current, available);
    const { connection } = resolved;
    const audience = submitted ? submitted.audience : current.audience;
    const name = submitted ? submitted.name : current.name;
    const role = submitted ? submitted.role : current.role;
    const asksWho = !targetAccount && audience === "other";
    const needsCurrentAccount = !targetAccount && audience === "self";
    const relayIsOff =
      connection === "relay" &&
      current.endpoints !== null &&
      current.endpoints.relayPairingUrl === null;
    const loading =
      current.endpoints === null || (needsCurrentAccount && current.currentAccountId === null);
    return {
      loading,
      audience,
      name,
      role,
      connection,
      connections: available.offered,
      connectionLost: resolved.lost,
      relayIsOff,
      showAudience: !targetAccount,
      showNameAndRole: asksWho,
      recipient: submitted ? submitted.recipient : recipientOf(audience, name),
      nameError: current.nameError,
      submitError: current.submitError,
      openRouteWarning: letsUninvitedIn(
        current.endpoints?.signInRules ?? null,
        connection,
        recipientRole(targetAccount, asksWho, role) === "collaborator",
      ),
      canSubmit:
        phase.step === "form" &&
        !loading &&
        current.endpoints?.current === true &&
        connection !== null &&
        !relayIsOff,
    };
  }

  function derive(current: Inputs): InviteFormState {
    const fields = deriveFields(current);
    const { phase } = current;
    if (phase.step !== "share") return { ...fields, step: phase.step };
    const timeLeftMs = phase.expiresAtMs - now();
    return {
      ...fields,
      step: "share",
      link: phase.link.url,
      linkKind: phase.link.kind,
      expiry: describeInviteExpiry(timeLeftMs),
      status: phase.progress.ending ?? (timeLeftMs <= 0 ? "expired" : "live"),
    };
  }

  let state = derive(inputs);

  /** A connection counts as shown once the user can see and pick it, not while a spinner is up. */
  function rememberShownConnection(): void {
    if (state.connection !== null && state.step === "form" && !state.loading) {
      inputs = { ...inputs, shownConnection: state.connection };
    }
  }
  rememberShownConnection();

  function publish(next: Partial<Inputs>): void {
    inputs = { ...inputs, ...next };
    state = derive(inputs);
    rememberShownConnection();
    for (const listener of listeners) listener();
  }

  function buildRequest(submitted: Submitted): AccessInvitationRequest | null {
    const expiresInMs = INVITE_EXPIRES_IN_MS;
    if (targetAccount) {
      return { targetKind: "existing_account", targetAccountId: targetAccount.id, expiresInMs };
    }
    if (submitted.audience === "self") {
      if (inputs.currentAccountId === null) return null;
      return {
        targetKind: "existing_account",
        targetAccountId: inputs.currentAccountId,
        expiresInMs,
      };
    }
    return {
      targetKind: "new_account",
      targetLabel: submitted.name,
      targetPermissions: [...ACCESS_PERMISSION_PRESETS[submitted.role]],
      expiresInMs,
    };
  }

  async function submit(): Promise<void> {
    if (!state.canSubmit || state.connection === null) return;
    const { connection } = state;
    if (state.showNameAndRole) {
      const nameError = validateName(inputs.name);
      if (nameError) {
        publish({ nameError });
        return;
      }
    }
    const submitted: Submitted = {
      audience: inputs.audience,
      name: inputs.name.trim(),
      role: inputs.role,
      connection,
      recipient: recipientOf(inputs.audience, inputs.name),
    };
    const request = buildRequest(submitted);
    if (request === null) return;
    publish({ phase: { step: "creating", submitted }, submitError: null, nameError: null });
    try {
      const created = await deps.createInvitation(request);
      const link = inputs.endpoints
        ? linksFor(created.token, inputs.endpoints)[connection]
        : undefined;
      if (link === undefined) {
        // The address went away while the invite was made. The unused invite expires on its own.
        publish({ phase: { step: "form" }, submitError: { kind: "noLink" } });
        return;
      }
      // The daemon's two timestamps share one clock, so their difference is the invite's lifetime
      // whatever this device's clock says. It is counted from now, when the invite arrived.
      const lifetimeMs =
        Date.parse(created.invitation.expiresAt) - Date.parse(created.invitation.createdAt);
      const { invitation } = created;
      const progress = inputs.directory
        ? followInvite(UNLISTED_INVITE, {
            invitation,
            directory: inputs.directory,
            expired: false,
          })
        : UNLISTED_INVITE;
      publish({
        phase: {
          step: "share",
          submitted,
          link,
          expiresAtMs: now() + lifetimeMs,
          invitation,
          progress,
        },
      });
    } catch (error) {
      publish({
        phase: { step: "form" },
        submitError: isDaemonConnectionLostError(error)
          ? { kind: "connectionLost" }
          : { kind: "failed", message: toErrorMessage(error) },
      });
    }
  }

  function applyDirectory(directory: AccessAccountsSnapshot): void {
    inputs = { ...inputs, directory };
    const { phase } = inputs;
    if (phase.step !== "share") return;
    const progress = followInvite(phase.progress, {
      invitation: phase.invitation,
      directory,
      expired: now() >= phase.expiresAtMs,
    });
    const next: Phase = { ...phase, progress };
    if (progress.ending === phase.progress.ending) {
      // The screen reads the same; keep what the next directory is compared with.
      inputs = { ...inputs, phase: next };
      return;
    }
    publish({ phase: next });
  }

  /** Edits count only while the form is open; the creating and share steps describe what was sent. */
  function editForm(next: Partial<Inputs>): void {
    if (inputs.phase.step === "form") publish(next);
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    applyCurrentAccount(currentAccountId) {
      if (inputs.currentAccountId !== currentAccountId) publish({ currentAccountId });
    },
    applyEndpoints(endpoints) {
      if (!sameEndpoints(inputs.endpoints, endpoints)) publish({ endpoints });
    },
    applyDirectory,
    setAudience: (audience) => editForm({ audience, nameError: null, submitError: null }),
    setName: (name) => editForm({ name, nameError: null, submitError: null }),
    setRole: (role) => editForm({ role }),
    setConnection(connection) {
      if (state.connections.includes(connection)) {
        editForm({ connectionChoice: connection, submitError: null });
      }
    },
    submit,
    refresh() {
      if (inputs.phase.step !== "share" || state.step !== "share") return;
      const next = derive(inputs);
      if (next.step !== "share") return;
      if (next.status === state.status && sameExpiry(next.expiry, state.expiry)) return;
      publish({});
    },
    startOver() {
      const { phase } = inputs;
      if (phase.step !== "share") return;
      // Inviting the same name again would create a second account for someone already in.
      const name = phase.progress.ending === "joined" ? "" : inputs.name;
      publish({ phase: { step: "form" }, name, submitError: null });
    },
  };
}
