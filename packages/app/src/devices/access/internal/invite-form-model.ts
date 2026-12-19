import { DaemonRpcError } from "@getpaseo/client";
import {
  ACCESS_PERMISSION_PRESETS,
  type AccessInvitationRequest,
  type AccessPermissionPreset,
} from "@getpaseo/protocol/access";
import {
  composeInviteLinks,
  type DirectEndpoint,
  type InviteLinks,
} from "@getpaseo/protocol/invite-links";
import { describeInviteExpiry, type InviteExpiry } from "./model";

/**
 * The `+ Pair or invite` form: who the invite is for, how they reach this host, and the link that
 * comes back. Plain data and commands with no React, so the whole flow is testable with a fake
 * `createInvitation`. See docs/forms.md.
 */

export type InviteAudience = "self" | "other";
export type InviteRole = AccessPermissionPreset;
export type InviteConnection = "relay" | "direct" | "tailscale";
export type InviteNameError = "required" | "tooLong";

/** Short on purpose: the link is a credential that goes through a chat or a QR code. */
export const INVITE_EXPIRES_IN_MS = 10 * 60_000;
/** The daemon refuses a longer account label. */
const MAX_NAME_LENGTH = 128;
const CONNECTION_ORDER: readonly InviteConnection[] = ["relay", "direct", "tailscale"];

export interface InviteEndpoints {
  /** The relay pairing URL, when relay is on. */
  relayPairingUrl: string | null;
  /** Relay is off and the host can turn it on. */
  canEnableRelay: boolean;
  /** Every TCP address the host listens on, best first. The first one a teammate can reach is used. */
  directEndpoints: DirectEndpoint[];
  /** The host's address on the tailnet, when Tailscale is on. */
  tailscaleEndpoint: DirectEndpoint | null;
}

export interface InviteTargetAccount {
  id: string;
  label: string;
}

export interface InviteFormSeed {
  /** The signed-in account, which `My device` adds a device to. Null until the host answers. */
  currentAccountId: string | null;
  /** Set when the form opens from `Add device` on a shared account. */
  targetAccount: InviteTargetAccount | null;
  /** Null until the host answers. */
  endpoints: InviteEndpoints | null;
}

export interface InviteFormDeps {
  createInvitation(
    request: AccessInvitationRequest,
  ): Promise<{ token: string; invitation: { createdAt: string; expiresAt: string } }>;
  now?(): number;
}

/** Why no invite came back. A failure without a message of its own is worded by the view. */
export type InviteSubmitError = { kind: "failed"; message: string | null } | { kind: "noLink" };

export interface InviteFormState {
  step: "form" | "creating" | "share";
  /** Still waiting for the host to say who is signed in or how it can be reached. */
  loading: boolean;
  audience: InviteAudience;
  name: string;
  role: InviteRole;
  /** The connection the invite goes over; null when the host has no address to share. */
  connection: InviteConnection | null;
  /** Connections the host can be reached by, in display order. */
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
  canSubmit: boolean;
  /** Set on the share step. */
  link: string | null;
  /** Time left on the share step, counted from the clock as of the last `refresh`. */
  expiry: InviteExpiry | null;
  /** The invite on the share step can no longer be used. */
  expired: boolean;
}

export interface InviteFormModel {
  getState(): InviteFormState;
  subscribe(listener: () => void): () => void;
  close(): void;
  /** Null when the host stops answering; the form goes back to loading. */
  applyCurrentAccount(accountId: string | null): void;
  applyEndpoints(endpoints: InviteEndpoints | null): void;
  setAudience(audience: InviteAudience): void;
  setName(name: string): void;
  setRole(role: InviteRole): void;
  setConnection(connection: InviteConnection): void;
  /** Creates the invite and moves to the share step. A failure stays on the form. */
  submit(): Promise<void>;
  /** Re-reads the clock. Listeners hear about it only when the time left or `expired` changed. */
  refresh(): void;
  /** Leaves the share step for a fresh invite to the same person. */
  startOver(): void;
}

/** What the form said when it was submitted. The creating and share steps describe this, not the form. */
interface Submitted {
  audience: InviteAudience;
  name: string;
  role: InviteRole;
  connection: InviteConnection;
  recipient: string | null;
}

interface Inputs {
  audience: InviteAudience;
  name: string;
  role: InviteRole;
  connectionChoice: InviteConnection | null;
  /** The connection the form last showed as chosen, so its disappearance is not silent. */
  shownConnection: InviteConnection | null;
  currentAccountId: string | null;
  endpoints: InviteEndpoints | null;
  step: InviteFormState["step"];
  nameError: InviteNameError | null;
  submitError: InviteSubmitError | null;
  submitted: Submitted | null;
  link: string | null;
  expiresAtMs: number | null;
}

/**
 * The links the host can offer over each connection. Composed with the one shared composer, so what
 * makes an address shareable (a loopback or unspecified host is not) is decided in one place.
 */
function linksFor(
  token: string,
  endpoints: InviteEndpoints,
): Record<InviteConnection, string | undefined> {
  const relay = composeInviteLinks({
    token,
    relayPairingUrl: endpoints.relayPairingUrl,
    directEndpoint: null,
  });
  const direct = firstDirectLink(token, endpoints.directEndpoints);
  const tailscale = composeInviteLinks({
    token,
    relayPairingUrl: null,
    directEndpoint: endpoints.tailscaleEndpoint,
  });
  return {
    relay: pickRelayLink(relay),
    direct,
    tailscale: tailscale.direct,
  };
}

/** The first address a teammate could reach; a loopback or unspecified one has no link. */
function firstDirectLink(token: string, endpoints: readonly DirectEndpoint[]): string | undefined {
  for (const directEndpoint of endpoints) {
    const link = composeInviteLinks({ token, relayPairingUrl: null, directEndpoint }).direct;
    if (link !== undefined) return link;
  }
  return undefined;
}

/** The app link opens Paseo already paired. The relay URI is for a CLI or SDK client. */
function pickRelayLink(links: InviteLinks): string | undefined {
  return links.app ?? links.relay;
}

interface Connections {
  /** Every connection worth showing, in display order. */
  offered: InviteConnection[];
  /** The ones that can hand out a link right now. Relay that is still off is offered but not ready. */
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

function validateName(name: string): InviteNameError | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return "required";
  if (trimmed.length > MAX_NAME_LENGTH) return "tooLong";
  return null;
}

function failureOf(error: unknown): InviteSubmitError {
  if (error instanceof DaemonRpcError)
    return { kind: "failed", message: error.userMessage || null };
  return {
    kind: "failed",
    message: error instanceof Error && error.message ? error.message : null,
  };
}

function sameExpiry(a: InviteExpiry | null, b: InviteExpiry | null): boolean {
  return a === b || (a !== null && b !== null && a.unit === b.unit && a.count === b.count);
}

export function openInviteForm(seed: InviteFormSeed, deps: InviteFormDeps): InviteFormModel {
  const now = deps.now ?? Date.now;
  const listeners = new Set<() => void>();
  let closed = false;
  let inputs: Inputs = {
    audience: "self",
    name: "",
    role: "collaborator",
    connectionChoice: null,
    shownConnection: null,
    currentAccountId: seed.currentAccountId,
    endpoints: seed.endpoints,
    step: "form",
    nameError: null,
    submitError: null,
    submitted: null,
    link: null,
    expiresAtMs: null,
  };

  /**
   * The chosen connection if it is still offered. A connection that was shown and is gone leaves
   * nothing chosen, so the invite never goes out over one the user did not pick. With nothing
   * shown yet, a ready one, else relay waiting to be turned on.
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
    if (seed.targetAccount) return seed.targetAccount.label;
    return audience === "other" ? name.trim() || null : null;
  }

  function derive(current: Inputs): InviteFormState {
    const available = availableConnections(current.endpoints);
    const connections = available.offered;
    const { submitted } = current;
    const resolved = submitted
      ? { connection: submitted.connection, lost: null }
      : resolveConnection(current, available);
    const { connection } = resolved;
    const audience = submitted ? submitted.audience : current.audience;
    const name = submitted ? submitted.name : current.name;
    const role = submitted ? submitted.role : current.role;
    const pinned = seed.targetAccount !== null;
    const asksWho = !pinned && audience === "other";
    const relayIsOff =
      connection === "relay" &&
      current.endpoints !== null &&
      current.endpoints.relayPairingUrl === null;
    const loading = current.endpoints === null || current.currentAccountId === null;
    const recipient = submitted ? submitted.recipient : recipientOf(audience, name);
    const timeLeftMs = current.expiresAtMs === null ? null : current.expiresAtMs - now();
    return {
      step: current.step,
      loading,
      audience,
      name,
      role,
      connection,
      connections,
      connectionLost: resolved.lost,
      relayIsOff,
      showAudience: !pinned,
      showNameAndRole: asksWho,
      recipient,
      nameError: current.nameError,
      submitError: current.submitError,
      canSubmit: current.step === "form" && !loading && connection !== null && !relayIsOff,
      link: current.link,
      expiry: timeLeftMs === null ? null : describeInviteExpiry(timeLeftMs),
      expired: timeLeftMs !== null && timeLeftMs <= 0,
    };
  }

  /** A connection counts as shown once the user can see and pick it, not while a spinner stands in. */
  function recordShownConnection(): void {
    if (state.connection !== null && state.step === "form" && !state.loading) {
      inputs = { ...inputs, shownConnection: state.connection };
    }
  }

  let state = derive(inputs);
  recordShownConnection();

  function publish(next: Partial<Inputs>): void {
    if (closed) return;
    inputs = { ...inputs, ...next };
    state = derive(inputs);
    recordShownConnection();
    for (const listener of listeners) listener();
  }

  function buildRequest(currentAccountId: string, submitted: Submitted): AccessInvitationRequest {
    if (seed.targetAccount) {
      return {
        targetKind: "existing_account",
        targetAccountId: seed.targetAccount.id,
        expiresInMs: INVITE_EXPIRES_IN_MS,
      };
    }
    if (submitted.audience === "self") {
      return {
        targetKind: "existing_account",
        targetAccountId: currentAccountId,
        expiresInMs: INVITE_EXPIRES_IN_MS,
      };
    }
    return {
      targetKind: "new_account",
      targetLabel: submitted.name,
      targetPermissions: [...ACCESS_PERMISSION_PRESETS[submitted.role]],
      expiresInMs: INVITE_EXPIRES_IN_MS,
    };
  }

  async function submit(): Promise<void> {
    const { currentAccountId, endpoints } = inputs;
    if (state.step !== "form" || !state.canSubmit || state.connection === null) return;
    if (currentAccountId === null || endpoints === null) return;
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
    publish({ step: "creating", submitted, submitError: null, nameError: null });
    try {
      const created = await deps.createInvitation(buildRequest(currentAccountId, submitted));
      const link = inputs.endpoints
        ? linksFor(created.token, inputs.endpoints)[connection]
        : undefined;
      if (link === undefined) {
        // The address went away while the invite was being made. The form comes back showing the
        // connections that are left; the unused invite expires on its own.
        publish({ step: "form", submitted: null, submitError: { kind: "noLink" } });
        return;
      }
      // The daemon's two timestamps share one clock, so their difference is the invite's lifetime
      // whatever this device's clock says. It is counted from now, when the invite arrived.
      const lifetimeMs =
        Date.parse(created.invitation.expiresAt) - Date.parse(created.invitation.createdAt);
      publish({ step: "share", link, expiresAtMs: now() + lifetimeMs });
    } catch (error) {
      publish({ step: "form", submitted: null, submitError: failureOf(error) });
    }
  }

  /** Edits only count while the form is open; the creating and share steps describe what was sent. */
  function editForm(next: Partial<Inputs>): void {
    if (inputs.step === "form") publish(next);
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      closed = true;
      listeners.clear();
    },
    applyCurrentAccount: (currentAccountId) => publish({ currentAccountId }),
    applyEndpoints: (endpoints) => publish({ endpoints }),
    setAudience: (audience) => editForm({ audience, nameError: null, submitError: null }),
    setName: (name) => editForm({ name, nameError: null, submitError: null }),
    setRole: (role) => editForm({ role }),
    setConnection: (connection) => {
      if (state.connections.includes(connection)) {
        editForm({ connectionChoice: connection, submitError: null });
      }
    },
    submit,
    refresh() {
      if (inputs.step !== "share") return;
      const next = derive(inputs);
      if (next.expired === state.expired && sameExpiry(next.expiry, state.expiry)) return;
      publish({});
    },
    startOver() {
      if (inputs.step !== "share") return;
      publish({
        step: "form",
        submitted: null,
        link: null,
        expiresAtMs: null,
        submitError: null,
      });
    },
  };
}
