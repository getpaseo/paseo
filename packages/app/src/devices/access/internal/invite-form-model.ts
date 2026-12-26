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
import { isDaemonConnectionLostError } from "@/utils/daemon-connection-error";
import { toErrorMessage } from "@/utils/error-messages";

/**
 * The invite sheet's model: either "Connect another device" (for your own account or another
 * person's account, opening straight on creating & sharing a QR code) or "Invite someone" (name
 * and honest role selector, then QR code). Plain data and commands with no React, so the whole
 * flow is testable with a fake `createInvitation`. See docs/forms.md.
 */

export type InviteRole = AccessPermissionPreset;
export type InviteConnection = "relay" | "direct" | "tailscale";
export type InviteNameError = "required" | "tooLong";
export type InviteStatus = "live" | InviteEnding;

/** Short on purpose: the link is a credential that goes through a chat or a QR code. */
export const INVITE_EXPIRES_IN_MS = 10 * 60_000;
/** The daemon refuses a longer account label. */
export const MAX_NAME_LENGTH = 128;
const CONNECTION_ORDER: readonly InviteConnection[] = ["relay", "direct", "tailscale"];

export type InviteRoleCapabilityKind = "allow" | "deny" | "host";

export interface InviteRoleCapabilityItem {
  readonly kind: InviteRoleCapabilityKind;
  readonly key: string;
}

export interface InviteRoleCapabilitySpec {
  readonly summaryKey: string;
  readonly headingKey: string;
  readonly items: readonly InviteRoleCapabilityItem[];
}

/**
 * Honest summary of what the app allows and refuses for each role, plus the Collaborator host-user
 * statement. Every allow/deny line matches `operation-permissions.ts`.
 */
export const INVITE_ROLE_CAPABILITIES: Record<InviteRole, InviteRoleCapabilitySpec> = {
  collaborator: {
    summaryKey: "devices.invite.roleSummaryCollaborator",
    headingKey: "devices.invite.roleHeadingCollaborator",
    items: [
      { kind: "allow", key: "devices.invite.capabilityRunAgents" },
      { kind: "allow", key: "devices.invite.capabilitySeeChats" },
      { kind: "deny", key: "devices.invite.capabilityHostSettingsCollaborator" },
      { kind: "deny", key: "devices.invite.capabilityManagePeopleCollaborator" },
      { kind: "host", key: "devices.invite.capabilityHostUserStatement" },
    ],
  },
  owner: {
    summaryKey: "devices.invite.roleSummaryOwner",
    headingKey: "devices.invite.roleHeadingOwner",
    items: [
      { kind: "allow", key: "devices.invite.capabilityRunAgents" },
      { kind: "allow", key: "devices.invite.capabilitySeeChats" },
      { kind: "allow", key: "devices.invite.capabilityHostSettingsOwner" },
      { kind: "allow", key: "devices.invite.capabilityManagePeopleOwner" },
      { kind: "deny", key: "devices.invite.capabilityRemoveFirstOwner" },
    ],
  },
};

export interface InviteEndpoints {
  /**
   * False while the host is away, or has come back and not yet answered again. The sheet still
   * shows its earlier answers and makes no invite from them.
   */
  current: boolean;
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

export type InviteFlow =
  | { kind: "connect_device"; targetAccount: InviteTargetAccount | null }
  | { kind: "invite_someone" };

export interface InviteFormSeed {
  flow: InviteFlow;
  /** The signed-in account, which `Connect another device` adds a device to. Null until the host says. */
  currentAccountId: string | null;
  /** True once `currentAccountId` was confirmed on the current connection. Defaults to `currentAccountId !== null`. */
  accountCurrent?: boolean;
  /** Non-null when reading the signed-in account failed on the current connection. */
  accountError?: string | null;
  /** Null until the host answers. */
  endpoints: InviteEndpoints | null;
}

export interface InviteFormDeps {
  createInvitation(
    request: AccessInvitationRequest,
  ): Promise<{ token: string; invitation: AccessInvitationSummary }>;
  /** Re-reads the signed-in account after an identity read failure. */
  retryAccount?(): void;
  now?(): number;
}

/** Whether the footer offers `Create new invite`, and whether it can act right now. */
export type InviteRetryState = "hidden" | "disabled" | "ready";

/** Why no invite came back. A failure without a message of its own is worded by the view. */
export type InviteSubmitError =
  | { kind: "failed"; message: string }
  | { kind: "connectionLost" }
  | { kind: "noLink" };

interface InviteFormFields {
  flow: InviteFlow;
  /** Waiting for the host to say how it can be reached, or which account to target. */
  loading: boolean;
  name: string;
  role: InviteRole;
  /** The connection the QR code / link is currently showing; null when none exists. */
  connection: InviteConnection | null;
  /** Connections that exist on the host, in display order. */
  connections: InviteConnection[];
  /** Relay is the selected connection, and the host has it turned off. */
  relayIsOff: boolean;
  /** Who the invite is for, or null for the Owner's own device. */
  recipient: string | null;
  nameError: InviteNameError | null;
  submitError: InviteSubmitError | null;
  /** Whether the Invite someone form can submit right now. */
  canSubmit: boolean;
  /** Whether the footer shows `Create new invite` and whether it can run right now. */
  retry: InviteRetryState;
}

/**
 * How the recipient uses a link: `open` is a web link that opens Paseo already paired, `paste` is a
 * host address that only Add host understands.
 */
export type InviteLinkKind = "open" | "paste";

/** The share step carries the link for the currently selected route (null when Relay tab is off). */
export type InviteFormState =
  | (InviteFormFields & { step: "form" | "creating" })
  | (InviteFormFields & {
      step: "share";
      link: string | null;
      /** Whether the recipient opens the link or pastes it into Add host. */
      linkKind: InviteLinkKind;
      /** Time left, counted from the clock as of the last `refresh`. */
      expiry: InviteExpiry;
      /** Anything but `live` means the link can no longer be used. */
      status: InviteStatus;
      /** Label of the newly added device once redeemed, when known. */
      joinedDeviceLabel: string | null;
    });

export interface InviteAccountUpdate {
  /** True once `accountId` has been confirmed on the current connection. Defaults to `accountId !== null`. */
  current?: boolean;
  /** Non-null when reading the signed-in account failed on the current connection. */
  error?: string | null;
}

export interface InviteFormModel {
  getState(): InviteFormState;
  subscribe(listener: () => void): () => void;
  /** Updates the signed-in account, whether it is confirmed on the current connection, and any read error. */
  applyCurrentAccount(accountId: string | null, update?: InviteAccountUpdate): void;
  applyEndpoints(endpoints: InviteEndpoints | null): void;
  /** The host's accounts directory, each time it arrives. Tells what became of the invite. */
  applyDirectory(directory: AccessAccountsSnapshot): void;
  setName(name: string): void;
  setRole(role: InviteRole): void;
  setConnection(connection: InviteConnection): void;
  /** Creates the invite for Invite someone and moves to the share step. */
  submit(): Promise<void>;
  /** Re-reads the clock. Listeners hear about it only when the time left or `status` changed. */
  refresh(): void;
  /**
   * Starts a fresh invite: in `connect_device`, immediately creates a new invite (or retries a
   * failed one); in `invite_someone`, returns to the form step keeping the name unless joined.
   */
  startOver(): void;
}

/** What was submitted when the invite was created. */
interface Submitted {
  name: string;
  role: InviteRole;
  recipient: string | null;
}

/** Where the flow is. Each step carries what only it has. */
type Phase =
  | { step: "form" }
  | { step: "creating"; submitted: Submitted }
  | {
      step: "share";
      submitted: Submitted;
      token: string;
      expiresAtMs: number;
      invitation: AccessInvitationSummary;
      progress: InviteProgress;
    };

interface Inputs {
  name: string;
  role: InviteRole;
  connectionChoice: InviteConnection | null;
  currentAccountId: string | null;
  accountCurrent: boolean;
  accountError: string | null;
  endpoints: InviteEndpoints | null;
  /** The last directory to arrive; it can list a new invite before the create request answers. */
  directory: AccessAccountsSnapshot | null;
  phase: Phase;
  /** True while `connect_device` should auto-create as soon as endpoints and account are ready. */
  wantsAutoCreate: boolean;
  nameError: InviteNameError | null;
  submitError: InviteSubmitError | null;
}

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
  const { flow } = seed;
  const targetAccount = flow.kind === "connect_device" ? flow.targetAccount : null;

  let inputs: Inputs = {
    name: "",
    role: "collaborator",
    connectionChoice: null,
    currentAccountId: seed.currentAccountId,
    accountCurrent: seed.accountCurrent ?? seed.currentAccountId !== null,
    accountError: seed.accountError ?? null,
    endpoints: seed.endpoints,
    directory: null,
    phase: { step: "form" },
    wantsAutoCreate: flow.kind === "connect_device",
    nameError: null,
    submitError: null,
  };
  let requestInFlight = false;

  interface CreationReadiness {
    available: Connections;
    targetAccountId: string | null;
    accountFailed: boolean;
    loading: boolean;
    readyToCreate: boolean;
  }

  /** One place decides whether the form has everything needed to issue an invite right now. */
  function resolveCreationReadiness(current: Inputs): CreationReadiness {
    const available = availableConnections(current.endpoints);
    const targetAccountId =
      flow.kind === "connect_device" ? (targetAccount?.id ?? current.currentAccountId) : null;
    const needsAccount = flow.kind === "connect_device" && targetAccount === null;
    const accountFailed = needsAccount && current.accountError !== null;
    const accountReady = !needsAccount || (targetAccountId !== null && current.accountCurrent);
    const loading =
      !accountFailed && (current.endpoints === null || (needsAccount && targetAccountId === null));
    const readyToCreate =
      !loading &&
      !accountFailed &&
      current.endpoints?.current === true &&
      available.ready.length > 0 &&
      accountReady;
    return { available, targetAccountId, accountFailed, loading, readyToCreate };
  }

  function resolveConnection(
    current: Inputs,
    { offered, ready }: Connections,
  ): InviteConnection | null {
    if (current.connectionChoice && offered.includes(current.connectionChoice)) {
      return current.connectionChoice;
    }
    return ready[0] ?? offered[0] ?? null;
  }

  function recipientOf(name: string): string | null {
    if (targetAccount) return targetAccount.label;
    return flow.kind === "invite_someone" ? name.trim() || null : null;
  }

  function deriveShareState(
    baseFields: Omit<InviteFormFields, "retry">,
    phase: Extract<Phase, { step: "share" }>,
    current: Inputs,
    readyToCreate: boolean,
  ): Extract<InviteFormState, { step: "share" }> {
    const timeLeftMs = phase.expiresAtMs - now();
    const shareLinks = current.endpoints ? linksFor(phase.token, current.endpoints) : null;
    const chosen =
      baseFields.connection && shareLinks ? (shareLinks[baseFields.connection] ?? null) : null;
    const linkKind: InviteLinkKind =
      chosen?.kind ?? (baseFields.connection === "relay" ? "open" : "paste");
    const joinedDeviceLabel =
      phase.progress.ending === "joined" ? phase.progress.deviceLabel : null;
    const status: InviteStatus = phase.progress.ending ?? (timeLeftMs <= 0 ? "expired" : "live");
    let retry: InviteRetryState = "hidden";
    if (status === "expired" || status === "inactive") {
      retry = flow.kind === "invite_someone" || readyToCreate ? "ready" : "disabled";
    }
    return {
      ...baseFields,
      retry,
      step: "share",
      link: chosen?.url ?? null,
      linkKind,
      expiry: describeInviteExpiry(timeLeftMs),
      status,
      joinedDeviceLabel,
    };
  }

  function derivePreShareState(
    baseFields: Omit<InviteFormFields, "retry">,
    phase: Exclude<Phase, { step: "share" }>,
    current: Inputs,
    readiness: CreationReadiness,
  ): Extract<InviteFormState, { step: "form" | "creating" }> {
    const waitingToAutoCreate =
      flow.kind === "connect_device" &&
      phase.step === "form" &&
      current.wantsAutoCreate &&
      baseFields.submitError === null &&
      readiness.loading;
    let retry: InviteRetryState = "hidden";
    if (
      flow.kind === "connect_device" &&
      phase.step === "form" &&
      baseFields.submitError !== null
    ) {
      retry = readiness.accountFailed || readiness.readyToCreate ? "ready" : "disabled";
    }
    return {
      ...baseFields,
      retry,
      step: waitingToAutoCreate ? "creating" : phase.step,
    };
  }

  function derive(current: Inputs): InviteFormState {
    const readiness = resolveCreationReadiness(current);
    const connection = resolveConnection(current, readiness.available);
    const { phase } = current;
    const submitted = phase.step === "form" ? null : phase.submitted;
    const name = submitted ? submitted.name : current.name;
    const role = submitted ? submitted.role : current.role;
    const relayIsOff =
      connection === "relay" &&
      current.endpoints !== null &&
      current.endpoints.relayPairingUrl === null;
    const submitError: InviteSubmitError | null =
      current.submitError ??
      (readiness.accountFailed && current.accountError !== null
        ? { kind: "failed", message: current.accountError }
        : null);

    const baseFields: Omit<InviteFormFields, "retry"> = {
      flow,
      loading: readiness.loading,
      name,
      role,
      connection,
      connections: readiness.available.offered,
      relayIsOff,
      recipient: submitted ? submitted.recipient : recipientOf(name),
      nameError: current.nameError,
      submitError,
      canSubmit: flow.kind === "invite_someone" && phase.step === "form" && readiness.readyToCreate,
    };

    if (phase.step === "share") {
      return deriveShareState(baseFields, phase, current, readiness.readyToCreate);
    }
    return derivePreShareState(baseFields, phase, current, readiness);
  }

  let state = derive(inputs);

  function notify(): void {
    state = derive(inputs);
    for (const listener of listeners) listener();
  }

  function publish(next: Partial<Inputs>): void {
    inputs = { ...inputs, ...next };
    notify();
  }

  function buildRequest(
    submitted: Submitted,
    targetAccountId: string | null,
  ): AccessInvitationRequest | null {
    const expiresInMs = INVITE_EXPIRES_IN_MS;
    if (flow.kind === "connect_device") {
      if (targetAccountId === null) return null;
      return { targetKind: "existing_account", targetAccountId, expiresInMs };
    }
    return {
      targetKind: "new_account",
      targetLabel: submitted.name,
      targetPermissions: [...ACCESS_PERMISSION_PRESETS[submitted.role]],
      expiresInMs,
    };
  }

  async function createInvite(): Promise<void> {
    if (requestInFlight) return;
    const { readyToCreate, targetAccountId } = resolveCreationReadiness(inputs);
    if (!readyToCreate) return;
    const submitted: Submitted = {
      name: inputs.name.trim(),
      role: inputs.role,
      recipient: recipientOf(inputs.name),
    };
    const request = buildRequest(submitted, targetAccountId);
    if (request === null) return;

    requestInFlight = true;
    publish({
      phase: { step: "creating", submitted },
      wantsAutoCreate: false,
      submitError: null,
      nameError: null,
    });
    try {
      const created = await deps.createInvitation(request);
      const afterLinks = inputs.endpoints ? linksFor(created.token, inputs.endpoints) : null;
      const anyLink = afterLinks
        ? CONNECTION_ORDER.some((connection) => afterLinks[connection] !== undefined)
        : false;
      if (!anyLink) {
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
          token: created.token,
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
    } finally {
      requestInFlight = false;
    }
  }

  function maybeAutoCreate(): void {
    if (
      flow.kind !== "connect_device" ||
      !inputs.wantsAutoCreate ||
      requestInFlight ||
      inputs.phase.step !== "form"
    ) {
      return;
    }
    if (!resolveCreationReadiness(inputs).readyToCreate) return;
    void createInvite();
  }

  // Trigger immediately when seeded ready for `connect_device`.
  maybeAutoCreate();

  async function submit(): Promise<void> {
    if (flow.kind !== "invite_someone" || !state.canSubmit) return;
    const nameError = validateName(inputs.name);
    if (nameError) {
      publish({ nameError });
      return;
    }
    await createInvite();
  }

  function applyDirectory(directory: AccessAccountsSnapshot): void {
    inputs = { ...inputs, directory };
    const { phase } = inputs;
    if (phase.step === "share") {
      const progress = followInvite(phase.progress, {
        invitation: phase.invitation,
        directory,
        expired: now() >= phase.expiresAtMs,
      });
      const next: Phase = { ...phase, progress };
      if (progress.ending === phase.progress.ending) {
        inputs = { ...inputs, phase: next };
        return;
      }
      publish({ phase: next });
      return;
    }
    maybeAutoCreate();
  }

  /** Edits count only while the Invite someone form is open. */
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
    applyCurrentAccount(currentAccountId, update) {
      const accountCurrent = update?.current ?? currentAccountId !== null;
      const accountError = update?.error ?? null;
      if (
        inputs.currentAccountId === currentAccountId &&
        inputs.accountCurrent === accountCurrent &&
        inputs.accountError === accountError
      ) {
        return;
      }
      publish({ currentAccountId, accountCurrent, accountError });
      maybeAutoCreate();
    },
    applyEndpoints(endpoints) {
      if (sameEndpoints(inputs.endpoints, endpoints)) return;
      publish({ endpoints });
      maybeAutoCreate();
    },
    applyDirectory,
    setName: (name) => editForm({ name, nameError: null, submitError: null }),
    setRole: (role) => editForm({ role }),
    setConnection(connection) {
      if (state.connections.includes(connection) && inputs.connectionChoice !== connection) {
        publish({ connectionChoice: connection });
      }
    },
    submit,
    refresh() {
      if (inputs.phase.step !== "share" || state.step !== "share") return;
      const next = derive(inputs);
      if (next.step !== "share") return;
      if (next.status === state.status && sameExpiry(next.expiry, state.expiry)) return;
      notify();
    },
    startOver() {
      if (flow.kind === "connect_device") {
        if (requestInFlight) return;
        const retryIdentity = resolveCreationReadiness(inputs).accountFailed;
        publish({
          phase: { step: "form" },
          wantsAutoCreate: true,
          submitError: null,
          ...(retryIdentity ? { accountError: null } : {}),
        });
        if (retryIdentity) {
          deps.retryAccount?.();
        }
        maybeAutoCreate();
        return;
      }
      const { phase } = inputs;
      if (phase.step !== "share") return;
      const name = phase.progress.ending === "joined" ? "" : inputs.name;
      publish({ phase: { step: "form" }, name, submitError: null });
    },
  };
}
