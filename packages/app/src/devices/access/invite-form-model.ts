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
  /** Where the host listens for TCP, as its main listener reports it. */
  directEndpoint: DirectEndpoint | null;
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
  ): Promise<{ token: string; invitation: { expiresAt: string } }>;
  now?(): number;
}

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
  /** Relay is the chosen connection, but the host has it turned off. */
  relayIsOff: boolean;
  showAudience: boolean;
  showNameAndRole: boolean;
  /** Who the invite is for, or null for the signed-in account's own device. */
  recipient: string | null;
  nameError: InviteNameError | null;
  submitError: string | null;
  canSubmit: boolean;
  /** Set on the share step. */
  link: string | null;
  expiry: InviteExpiry | null;
}

export interface InviteFormModel {
  getState(): InviteFormState;
  subscribe(listener: () => void): () => void;
  close(): void;
  applyCurrentAccount(accountId: string): void;
  applyEndpoints(endpoints: InviteEndpoints): void;
  setAudience(audience: InviteAudience): void;
  setName(name: string): void;
  setRole(role: InviteRole): void;
  setConnection(connection: InviteConnection): void;
  /** Creates the invite and moves to the share step. A failure stays on the form. */
  submit(): Promise<void>;
}

interface Inputs {
  audience: InviteAudience;
  name: string;
  role: InviteRole;
  connectionChoice: InviteConnection | null;
  currentAccountId: string | null;
  endpoints: InviteEndpoints | null;
  step: InviteFormState["step"];
  nameError: InviteNameError | null;
  submitError: string | null;
  link: string | null;
  expiry: InviteExpiry | null;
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
  const direct = composeInviteLinks({
    token,
    relayPairingUrl: null,
    directEndpoint: endpoints.directEndpoint,
  });
  const tailscale = composeInviteLinks({
    token,
    relayPairingUrl: null,
    directEndpoint: endpoints.tailscaleEndpoint,
  });
  return {
    relay: pickRelayLink(relay),
    direct: direct.direct,
    tailscale: tailscale.direct,
  };
}

/** The app link opens Paseo already paired. The relay URI is for a CLI or SDK client. */
function pickRelayLink(links: InviteLinks): string | undefined {
  return links.app ?? links.relay;
}

function availableConnections(endpoints: InviteEndpoints | null): InviteConnection[] {
  if (endpoints === null) return [];
  // Which links exist does not depend on the token, so a placeholder tells which connections work.
  const links = linksFor("probe", endpoints);
  return CONNECTION_ORDER.filter((connection) => {
    if (connection === "relay") {
      return links.relay !== undefined || endpoints.canEnableRelay;
    }
    return links[connection] !== undefined;
  });
}

function validateName(name: string): InviteNameError | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return "required";
  if (trimmed.length > MAX_NAME_LENGTH) return "tooLong";
  return null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
    currentAccountId: seed.currentAccountId,
    endpoints: seed.endpoints,
    step: "form",
    nameError: null,
    submitError: null,
    link: null,
    expiry: null,
  };

  function resolveConnection(
    current: Inputs,
    connections: readonly InviteConnection[],
  ): InviteConnection | null {
    if (current.connectionChoice && connections.includes(current.connectionChoice)) {
      return current.connectionChoice;
    }
    return connections[0] ?? null;
  }

  function derive(current: Inputs): InviteFormState {
    const connections = availableConnections(current.endpoints);
    const connection = resolveConnection(current, connections);
    const pinned = seed.targetAccount !== null;
    const asksWho = !pinned && current.audience === "other";
    const relayIsOff =
      connection === "relay" &&
      current.endpoints !== null &&
      current.endpoints.relayPairingUrl === null;
    const loading = current.endpoints === null || current.currentAccountId === null;
    let recipient: string | null = null;
    if (pinned) {
      recipient = seed.targetAccount?.label ?? null;
    } else if (asksWho) {
      recipient = current.name.trim() || null;
    }
    return {
      step: current.step,
      loading,
      audience: current.audience,
      name: current.name,
      role: current.role,
      connection,
      connections,
      relayIsOff,
      showAudience: !pinned,
      showNameAndRole: asksWho,
      recipient,
      nameError: current.nameError,
      submitError: current.submitError,
      canSubmit: !loading && connection !== null && !relayIsOff,
      link: current.link,
      expiry: current.expiry,
    };
  }

  let state = derive(inputs);

  function publish(next: Partial<Inputs>): void {
    if (closed) return;
    inputs = { ...inputs, ...next };
    state = derive(inputs);
    for (const listener of listeners) listener();
  }

  function buildRequest(currentAccountId: string): AccessInvitationRequest {
    if (seed.targetAccount) {
      return {
        targetKind: "existing_account",
        targetAccountId: seed.targetAccount.id,
        expiresInMs: INVITE_EXPIRES_IN_MS,
      };
    }
    if (inputs.audience === "self") {
      return {
        targetKind: "existing_account",
        targetAccountId: currentAccountId,
        expiresInMs: INVITE_EXPIRES_IN_MS,
      };
    }
    return {
      targetKind: "new_account",
      targetLabel: inputs.name.trim(),
      targetPermissions: [...ACCESS_PERMISSION_PRESETS[inputs.role]],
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
    publish({ step: "creating", submitError: null, nameError: null });
    try {
      const created = await deps.createInvitation(buildRequest(currentAccountId));
      const link = inputs.endpoints
        ? linksFor(created.token, inputs.endpoints)[connection]
        : undefined;
      if (link === undefined) {
        // The address went away while the invite was being made. The form comes back showing the
        // connections that are left; the unused invite expires on its own.
        publish({ step: "form" });
        return;
      }
      publish({
        step: "share",
        link,
        expiry: describeInviteExpiry(Date.parse(created.invitation.expiresAt) - now()),
      });
    } catch (error) {
      publish({ step: "form", submitError: messageOf(error) });
    }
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
    setAudience: (audience) => publish({ audience, nameError: null, submitError: null }),
    setName: (name) => publish({ name, nameError: null, submitError: null }),
    setRole: (role) => publish({ role }),
    setConnection: (connection) => {
      if (state.connections.includes(connection)) {
        publish({ connectionChoice: connection, submitError: null });
      }
    },
    submit,
  };
}
