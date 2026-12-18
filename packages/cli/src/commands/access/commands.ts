import type { Command } from "commander";
import {
  ACCESS_PERMISSION_PRESETS,
  type AccessAccountEntry,
  type AccessInvitationSummary,
  type AccessPermissionPreset,
  type AccessPolicy,
} from "@getpaseo/protocol/access";
import type {
  CommandError,
  CommandOptions,
  OutputOptions,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";
import { renderTable } from "../../output/table.js";
import { parseDuration } from "../../utils/duration.js";
import {
  accessCommandError,
  openAccessControl,
  parseRevokeTarget,
  type AccessControl,
  type RevokeTarget,
} from "./control.js";
import { composeInviteLinks, type InviteLinks } from "./invite-links.js";

async function withAccessControl<T>(
  options: CommandOptions,
  operation: (control: AccessControl) => Promise<T>,
): Promise<T> {
  const control = await openAccessControl(options.daemonTarget);
  try {
    return await operation(control);
  } finally {
    await control.close();
  }
}

function single<T>(data: T, schema: OutputSchema<T>): SingleResult<T> {
  return { type: "single", data, schema };
}

function invalidOptions(message: string): CommandError {
  return accessCommandError("INVALID_OPTIONS", message);
}

// ---------------------------------------------------------------------------
// status / protect
// ---------------------------------------------------------------------------

export interface AccessPolicyView {
  mode: AccessPolicy["mode"];
  relayRequiresAuth: boolean;
  updatedAt: string;
  account: { id: string; label: string };
  /** The daemon is stopped; the policy was read or written in `paseo.db`. */
  offline: boolean;
  /** Remote sessions closed because the policy changed. Only set by `protect`. */
  disconnectedSessionCount?: number;
}

function describePolicy(view: AccessPolicyView): string {
  if (view.mode === "protected") {
    return "protected (clients must be paired devices or hold an invitation)";
  }
  return view.relayRequiresAuth
    ? "open on your network, paired devices only through the relay"
    : "open (no pairing required)";
}

// The password is a separate way in. Turning protection on or off leaves it as it is.
const PASSWORD_NOTE =
  "A daemon password, if one is set, still admits its holder. Manage it with: paseo daemon set-password";

const policySchema: OutputSchema<AccessPolicyView> = {
  idField: "mode",
  columns: [
    { header: "MODE", field: "mode" },
    { header: "RELAY AUTH", field: (view) => (view.relayRequiresAuth ? "required" : "off") },
    { header: "ACCOUNT", field: (view) => view.account.label },
  ],
  renderHuman: (result) => {
    const view = result.data as AccessPolicyView;
    const lines = [
      `Access:  ${describePolicy(view)}`,
      `Account: ${view.account.label} (${view.account.id})`,
      view.offline
        ? "Daemon:  stopped, editing paseo.db directly; the next start picks this up"
        : "Daemon:  running",
      PASSWORD_NOTE,
    ];
    if (view.disconnectedSessionCount) {
      lines.push(`Disconnected ${view.disconnectedSessionCount} other session(s).`);
    }
    return lines.join("\n");
  },
};

function toPolicyView(input: {
  control: AccessControl;
  state: { policy: AccessPolicy; account: { id: string; label: string } };
  disconnectedSessionCount?: number;
}): AccessPolicyView {
  const { control, state, disconnectedSessionCount } = input;
  return {
    mode: state.policy.mode,
    relayRequiresAuth: state.policy.relayRequiresAuth,
    updatedAt: state.policy.updatedAt,
    account: { id: state.account.id, label: state.account.label },
    offline: control.offline,
    ...(disconnectedSessionCount !== undefined ? { disconnectedSessionCount } : {}),
  };
}

export async function runStatusCommand(
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<AccessPolicyView>> {
  return withAccessControl(options, async (control) =>
    single(toPolicyView({ control, state: await control.getStatus() }), policySchema),
  );
}

function policyChangeFor(options: CommandOptions): Parameters<AccessControl["setPolicy"]>[0] {
  if (options.off === true) {
    return { mode: "open", relayRequiresAuth: false };
  }
  if (options.relayOnly === true) {
    return { mode: "open", relayRequiresAuth: true };
  }
  return { mode: "protected" };
}

export async function runProtectCommand(
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<AccessPolicyView>> {
  if (options.off === true && options.relayOnly === true) {
    throw invalidOptions("Choose either --off or --relay-only, not both.");
  }
  const change = policyChangeFor(options);
  return withAccessControl(options, async (control) => {
    const applied = await control.setPolicy(change);
    const status = await control.getStatus();
    return single(
      toPolicyView({
        control,
        state: { ...status, policy: applied.policy },
        disconnectedSessionCount: applied.disconnectedSessionCount,
      }),
      policySchema,
    );
  });
}

// ---------------------------------------------------------------------------
// invite
// ---------------------------------------------------------------------------

export interface AccessInviteView {
  invitationId: string;
  /** Shown once. The daemon keeps only its hash. */
  token: string;
  expiresAt: string;
  target: {
    kind: "new_account" | "existing_account";
    accountId?: string;
    label?: string;
    role?: string;
  };
  links: InviteLinks;
  offline: boolean;
}

const inviteSchema: OutputSchema<AccessInviteView> = {
  idField: "token",
  columns: [
    { header: "INVITATION", field: "invitationId" },
    { header: "EXPIRES", field: "expiresAt" },
  ],
  renderHuman: (result) => {
    const view = result.data as AccessInviteView;
    const who =
      view.target.kind === "new_account"
        ? `${view.target.label} (${view.target.role})`
        : `a new device for ${view.target.accountId}`;
    const lines = [
      `Invitation for ${who}`,
      `  Single use, expires ${view.expiresAt}`,
      "",
      `Token:  ${view.token}`,
    ];
    if (view.links.app) lines.push(`App:    ${view.links.app}`);
    if (view.links.relay) lines.push(`Relay:  paseo --host '${view.links.relay}' ls`);
    if (view.links.direct) lines.push(`Direct: paseo --host '${view.links.direct}' ls`);
    if (!view.links.app && !view.links.direct) {
      lines.push(
        "",
        "No shareable address found. Enable relay (paseo daemon pair --relay) or expose the daemon's",
        "TCP port, then append ?invite=<token> to the address you share.",
      );
    }
    return lines.join("\n");
  },
};

const MAX_ACCOUNT_LABEL_LENGTH = 128;

function parseRole(value: unknown): AccessPermissionPreset {
  const role = value ?? "collaborator";
  if (role !== "owner" && role !== "collaborator") {
    throw invalidOptions(`--role must be owner or collaborator, not ${String(role)}.`);
  }
  return role;
}

function parseExpiresInMs(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  let milliseconds: number;
  try {
    milliseconds = parseDuration(String(value));
  } catch (error) {
    throw invalidOptions(error instanceof Error ? error.message : String(error));
  }
  if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
    throw invalidOptions("--expires must be a positive duration, such as 10m or 2h.");
  }
  return milliseconds;
}

export async function runInviteCommand(
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<AccessInviteView>> {
  const label = typeof options.account === "string" ? options.account.trim() : undefined;
  const addDevice = typeof options.addDevice === "string" ? options.addDevice : undefined;
  if ((label ? 1 : 0) + (addDevice ? 1 : 0) !== 1) {
    throw invalidOptions("Pass exactly one of --account <name> or --add-device <accountId>.");
  }
  if (addDevice && options.role !== undefined) {
    throw invalidOptions("--role applies to a new account; --add-device keeps the account's role.");
  }
  if (label && label.length > MAX_ACCOUNT_LABEL_LENGTH) {
    throw invalidOptions(
      `The account name must be ${MAX_ACCOUNT_LABEL_LENGTH} characters or fewer.`,
    );
  }
  const role = parseRole(options.role);
  const expiresInMs = parseExpiresInMs(options.expires);

  return withAccessControl(options, async (control) => {
    const created = await control.createInvitation(
      addDevice
        ? { targetKind: "existing_account", targetAccountId: addDevice, expiresInMs }
        : {
            targetKind: "new_account",
            targetLabel: label,
            targetPermissions: [...ACCESS_PERMISSION_PRESETS[role]],
            expiresInMs,
          },
    );
    const links = composeInviteLinks({
      token: created.token,
      relayPairingUrl: await control.getRelayPairingUrl().catch(() => null),
      directEndpoint: control.getDirectEndpoint(),
    });
    return single(
      {
        invitationId: created.invitation.id,
        token: created.token,
        expiresAt: created.invitation.expiresAt,
        target: addDevice
          ? { kind: "existing_account", accountId: addDevice }
          : { kind: "new_account", label, role },
        links,
        offline: control.offline,
      },
      inviteSchema,
    );
  });
}

// ---------------------------------------------------------------------------
// ls
// ---------------------------------------------------------------------------

export interface AccessListView {
  accounts: Array<{
    id: string;
    label: string;
    kind: AccessAccountEntry["kind"];
    devices: Array<{ id: string; label: string; clientType: string; lastUsedAt: string }>;
  }>;
  invitations: Array<{
    id: string;
    kind: AccessInvitationSummary["targetKind"];
    target: string;
    expiresAt: string;
  }>;
}

function toListView(snapshot: {
  accounts: AccessAccountEntry[];
  invitations: AccessInvitationSummary[];
}): AccessListView {
  return {
    accounts: snapshot.accounts.map((account) => ({
      id: account.id,
      label: account.label,
      kind: account.kind,
      devices: (account.credentials ?? []).map((device) => ({
        id: device.id,
        label: device.label,
        clientType: device.clientType,
        lastUsedAt: device.lastUsedAt,
      })),
    })),
    invitations: snapshot.invitations.map((invitation) => ({
      id: invitation.id,
      kind: invitation.targetKind,
      target: invitation.targetLabel ?? invitation.targetAccountId ?? "(unnamed)",
      expiresAt: invitation.expiresAt,
    })),
  };
}

const listSchema: OutputSchema<AccessListView> = {
  idField: (view) => view.accounts.map((account) => account.id).join("\n"),
  columns: [{ header: "ACCOUNTS", field: (view) => view.accounts.length }],
  renderHuman: (result, options: OutputOptions) => {
    const view = result.data as AccessListView;
    const sections = [
      renderTable(
        {
          type: "list",
          data: view.accounts,
          schema: {
            idField: "id",
            columns: [
              { header: "ACCOUNT", field: "id" },
              { header: "NAME", field: "label" },
              { header: "KIND", field: "kind" },
              { header: "DEVICES", field: (account) => account.devices.length },
            ],
          },
        },
        options,
      ),
    ];
    const devices = view.accounts.flatMap((account) =>
      account.devices.map((device) => ({ ...device, account: account.label })),
    );
    if (devices.length > 0) {
      sections.push(
        renderTable(
          {
            type: "list",
            data: devices,
            schema: {
              idField: "id",
              columns: [
                { header: "DEVICE", field: "id" },
                { header: "ACCOUNT", field: "account" },
                { header: "NAME", field: "label" },
                { header: "CLIENT", field: "clientType" },
                { header: "LAST USED", field: "lastUsedAt" },
              ],
            },
          },
          options,
        ),
      );
    }
    if (view.invitations.length > 0) {
      sections.push(
        renderTable(
          {
            type: "list",
            data: view.invitations,
            schema: {
              idField: "id",
              columns: [
                { header: "INVITATION", field: "id" },
                { header: "FOR", field: "target" },
                { header: "EXPIRES", field: "expiresAt" },
              ],
            },
          },
          options,
        ),
      );
    }
    return sections.join("\n\n");
  },
};

export async function runListCommand(
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<AccessListView>> {
  return withAccessControl(options, async (control) =>
    single(toListView(await control.list()), listSchema),
  );
}

// ---------------------------------------------------------------------------
// revoke
// ---------------------------------------------------------------------------

export interface AccessRevokeView {
  id: string;
  kind: RevokeTarget["kind"];
  revoked: boolean;
}

const revokeSchema: OutputSchema<AccessRevokeView> = {
  idField: "id",
  columns: [
    { header: "ID", field: "id" },
    { header: "KIND", field: "kind" },
  ],
  renderHuman: (result) => {
    const view = result.data as AccessRevokeView;
    return `Revoked ${view.kind} ${view.id}.`;
  },
};

export async function runRevokeCommand(
  id: string,
  options: CommandOptions,
  _command: Command,
): Promise<SingleResult<AccessRevokeView>> {
  const target = parseRevokeTarget(id);
  return withAccessControl(options, async (control) => {
    if (!(await control.revoke(target))) {
      throw accessCommandError(
        "NOT_FOUND",
        `No active ${target.kind} ${target.id}`,
        "List what exists with: paseo access ls",
      );
    }
    return single({ ...target, revoked: true }, revokeSchema);
  });
}
