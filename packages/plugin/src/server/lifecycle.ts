import type { AgentToolDefinition } from "./agent-tools.js";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentSessionConfig,
  JsonValue,
} from "@getpaseo/protocol/agent-types";
import type { PaseoApi } from "@getpaseo/client";
import type { WorkspaceCreateRequest } from "@getpaseo/protocol/messages";
import type {
  PluginAccessAdmitDecision,
  PluginAccessAdmitRequest,
  PluginAccessAuthMethod,
  PluginAccessInvitationRequest,
  PluginAccessPolicyChangeRequest,
  PluginAccessPolicyDecision,
  PluginAccessRequirement,
  PluginAccessSessionCloseReason,
  PluginAccount,
  PluginAgentMessageBeforeRequest,
  PluginAgentPermissionDecision,
  PluginCallOrigin,
} from "./access.js";

export interface PluginHookContext {
  readonly paseo: PaseoApi;
  readonly signal: AbortSignal;
  readonly account: PluginAccount;
  readonly origin: PluginCallOrigin;
}

export interface PluginHookWorkspace {
  id: string;
  projectId: string | null;
  cwd: string;
  name: string | null;
  archivedAt: string | null;
  /** True when the workspace comes from an untrusted source such as a fork change request. */
  readonly untrusted: boolean;
  /** Data plugins stored on the workspace. Paseo never reads a key. */
  metadata: Record<string, JsonValue>;
}

export interface PluginHookWorktree {
  path: string;
  branch: string;
  sourceCheckout: string;
  /** True when the worktree comes from an untrusted source such as a fork change request. */
  readonly untrusted: boolean;
}

/** Resolved creation options before Git fetches refs or chooses a unique branch name. */
export type PluginWorktreeCreateRequest = {
  readonly repoRoot: string;
  readonly sourceCheckout: string;
  branch: string;
  slug: string;
  path: string;
} & (
  | {
      kind: "branch-off";
      baseRef: string;
      /** Where the new branch starts when that is not `baseRef`, such as a fork's head. */
      readonly startPoint?: string;
    }
  | { kind: "checkout-branch" }
  | {
      kind: "checkout-change-request";
      baseRef: string;
      forge: string;
      changeRequestNumber: number;
      headRef: string;
      headRepositoryOwner?: string;
      headRepository?: string;
      checkoutRefs?: { remoteName?: string; remoteRef: string }[];
      pushRemoteUrl?: string;
      trackOriginHead?: boolean;
    }
  | {
      kind: "checkout-github-pr";
      baseRef: string;
      githubPrNumber: number;
      headRef: string;
      headRepositoryOwner?: string;
      checkoutRefs?: { remoteName?: string; remoteRef: string }[];
      pushRemoteUrl?: string;
      trackOriginHead?: boolean;
    }
);

/**
 * A launcher Paseo starts a process behind: the process runs as `[...wrap, command, ...args]`.
 * The executable is an absolute path on the daemon host. Each element is one argument; no shell
 * parses them, except that Windows runs a `.cmd` or `.bat` executable through cmd.exe. A later
 * hook may omit the wrap or return the same one; a different wrap fails the operation.
 */
export type PluginLaunchWrap = readonly [executable: string, ...args: string[]];

/** A terminal Paseo is about to create in a workspace. */
export interface PluginTerminalCreateRequest {
  readonly workspaceId: string;
  readonly cwd: string;
  /**
   * `agent`: an agent's Paseo tool. `script`: a `paseo.json` script or service. `worktree`: a
   * `paseo.json` worktree terminal. `client`: everything else (the app, CLI, SDK, plugins).
   */
  readonly source: "client" | "agent" | "script" | "worktree";
  readonly name: string | null;
  /** The program the terminal starts, or `null` for the user's default shell. */
  readonly command: string | null;
  readonly args: readonly string[];
  /** What Paseo types into the shell once it starts: the command of a script or worktree terminal. */
  readonly input: string | null;
  /** Environment overrides for the terminal; excludes the daemon's inherited environment. */
  env: Record<string, string>;
  /** Start the terminal as `[...wrap, command, ...args]`; with no `command`, the default shell. */
  wrap?: PluginLaunchWrap;
}

/**
 * A command Paseo is about to run outside a terminal: a `paseo.json` worktree setup or teardown
 * command, or the `servicePorts.portScript` that picks a service's port (from `paseo.json` or the
 * daemon config).
 */
export interface PluginCommandRunRequest {
  /** Null when a worktree is archived by path and no workspace record remains. */
  readonly workspaceId: string | null;
  readonly cwd: string;
  /** `port` is the port script. Later releases can add values, so handle one you do not know. */
  readonly purpose: "setup" | "teardown" | "port";
  /**
   * The command as configured. Paseo runs setup and teardown through a shell, and `portScript` as
   * an executable without a shell.
   */
  readonly command: string;
  /** Environment overrides for the command; excludes the daemon's inherited environment. */
  env: Record<string, string>;
  /**
   * Start setup and teardown's shell as `[...wrap, shell, ...shellArgs]`, and `portScript` as
   * `[...wrap, command, ...args]`.
   */
  wrap?: PluginLaunchWrap;
}

/** Something archiving a workspace would destroy or interrupt that Restore cannot bring back. */
export interface PluginArchiveWarning {
  /** A complete sentence shown to the user as written. */
  message: string;
  /** Your own stable id for this kind of warning. */
  code?: string;
}

/** Waiting checks that report warnings instead of changing a request. */
export interface PluginHookChecks {
  /**
   * Runs before a non-forced archive and when a client previews one. Report what archiving would
   * destroy or interrupt; change nothing. Any warning blocks the archive until the user forces it.
   */
  "workspace.archive.before": {
    payload: { workspace: PluginHookWorkspace };
    result: { warnings: PluginArchiveWarning[] };
  };
  /** Runs after authentication and before a session becomes active. */
  "access.admit.before": {
    payload: { request: PluginAccessAdmitRequest };
    result: PluginAccessAdmitDecision;
  };
  /** Blocking gate before changing access control policy or local daemon password. */
  "access.policy.before": {
    payload: { request: PluginAccessPolicyChangeRequest };
    result: PluginAccessPolicyDecision;
  };
  /** Blocking gate before creating or redeeming an access invitation. */
  "access.invitation.before": {
    payload: { request: PluginAccessInvitationRequest };
    result: PluginAccessPolicyDecision;
  };
  /** Blocking gate before a pending agent permission request is shown to users. */
  "agent.permission.before": {
    payload: { agent: PluginHookAgent; request: AgentPermissionRequest };
    result: PluginAgentPermissionDecision;
  };
  /** Coarse turn-level blocking gate before dispatching or queueing a prompt to an agent. */
  "agent.message.before": {
    payload: { request: PluginAgentMessageBeforeRequest };
    result: PluginAccessPolicyDecision;
  };
}

export interface PluginHookAgent {
  id: string;
  workspaceId: string | null;
  parentAgentId: string | null;
  provider: string;
  cwd: string;
  title: string | null;
  /** A helper hidden from tabs, lists and attention. Fixed at creation. */
  readonly background: boolean;
  /** Data plugins stored on the agent. Paseo never reads a key. */
  metadata: Record<string, JsonValue>;
}

export interface PluginSessionOpenCapabilities {
  /** True when Paseo delivers attached plugin tools (`request.tools`) to this session. */
  readonly tools: boolean;
  /** Tool names blocked by provider Paseo tool policy for this session, if any. */
  readonly disabledTools: readonly string[];
  /** True when this provider applies `appendSystemPrompt` instructions. */
  readonly appendSystemPrompt: boolean;
  /** True when this provider accepts `mcpServers` entries. */
  readonly mcpServers: boolean;
}

/**
 * One of Paseo's own helper agents, which write text from a workspace's content: commit messages,
 * pull request titles and bodies, and a new workspace's title and branch name.
 */
export interface PluginAgentHelper {
  readonly kind: "commit-message" | "pull-request" | "workspace-name";
  /**
   * The workspace the helper works for, or `null` when Paseo doesn't know it. The helper itself
   * belongs to no workspace, so the request's own `workspaceId` stays `null`.
   */
  readonly workspaceId: string | null;
}

export interface PluginSessionOpenRequest {
  agentId: string;
  workspaceId: string | null;
  provider: string;
  cwd: string;
  reason: "create" | "resume" | "refresh" | "import";
  purpose: "interactive" | "history";
  readonly title: string | null;
  /** A helper hidden from tabs, lists and attention. Fixed at creation. */
  readonly background: boolean;
  readonly labels: Readonly<Record<string, string>>;
  readonly metadata: Readonly<Record<string, JsonValue>>;
  /** Effective capabilities for this open. Read-only; omitted returns keep it unchanged. */
  readonly capabilities: PluginSessionOpenCapabilities;
  /** Set when the agent is one of Paseo's helpers. Paseo's tools are off for helpers. */
  readonly helper?: PluginAgentHelper;
  /** Instructions appended for this open; not saved on the agent. */
  appendSystemPrompt?: string[];
  tools: AgentToolDefinition[];
  env: Record<string, string>;
  mcpServers: NonNullable<AgentSessionConfig["mcpServers"]>;
  /**
   * Start the provider's harness as `[...wrap, command, ...args]`. Only a provider whose snapshot
   * entry has `launchWrap: true` applies it; any other provider fails the open. Not saved on the
   * agent.
   */
  wrap?: PluginLaunchWrap;
}

export type PluginTurnOutcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string; code?: string } }
  | { kind: "canceled"; reason: string };

export interface PluginHookEvents {
  "agent.turn.before": { agent: PluginHookAgent; turnId: string | null };
  "agent.turn.after": {
    agent: PluginHookAgent;
    turnId: string | null;
    /**
     * The payload carries no history. Read the end of the latest turn with
     * `paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })`
     * and keep the entries whose `turnId` equals this `turnId`. The result is empty when a newer turn
     * started before the read, or when `turnId` is `null`. The page holds as much of the turn as fits
     * the host's page budget (200 rows / 512 KiB), so a large turn can start on an earlier page. For
     * the entire turn, walk `timeline.pages({ wholeTurns: true })` until an entry has another `turnId`.
     */
    outcome: PluginTurnOutcome;
  };
  "agent.permission.after": {
    agent: PluginHookAgent;
    requestId: string;
    resolution: AgentPermissionResponse;
  };
  "agent.archive.after": { agent: PluginHookAgent; archivedAt: string };
  "agent.create.after": { agent: PluginHookAgent };
  "agent.close.after": { agent: PluginHookAgent };
  "workspace.create.after": { workspace: PluginHookWorkspace };
  "workspace.archive.after": { workspace: PluginHookWorkspace };
  "access.admit.after":
    | {
        outcome: "admitted";
        authMethod: PluginAccessAuthMethod;
        sessionId: string;
        credentialId: string | null;
        resumed: boolean;
      }
    | {
        outcome: "rejected";
        authMethod: PluginAccessAuthMethod;
        reason: string;
      };
  "access.session.close.after": {
    sessionId: string;
    reason: PluginAccessSessionCloseReason;
  };
  "access.account.change.after":
    | {
        action: "created" | "updated";
        accountId: string;
        labelChanged: boolean;
        permissionsChanged: boolean;
      }
    | {
        action: "revoked";
        accountId: string;
      }
    | {
        action: "credential_revoked";
        credentialId: string;
        accountId: string | null;
      };
  "access.invitation.change.after": {
    action: "created" | "redeemed" | "revoked";
    invitationId: string | null;
    targetAccountId: string | null;
  };
  "access.policy.change.after": {
    previousMode: "open" | "protected";
    mode: "open" | "protected";
    previousRelayRequiresAuth: boolean;
    relayRequiresAuth: boolean;
    enrolledCredentialId: string | null;
  };
  "access.denied.after": {
    operation: string;
    requirement: PluginAccessRequirement;
    reason: string;
  };
}

export interface PluginHookRequests {
  "worktree.create.before": PluginWorktreeCreateRequest;
  "agent.create.before": {
    config: AgentSessionConfig;
    env?: Record<string, string>;
    /** Stored on the new agent. Always present in the payload; return it changed to change it. */
    metadata?: Record<string, JsonValue>;
    /** The workspace the agent is created in, which `config.cwd` alone does not identify. */
    readonly workspaceId: string | null;
  };
  "agent.open.before": PluginSessionOpenRequest;
  "workspace.create.before": Omit<WorkspaceCreateRequest, "type" | "requestId">;
  "terminal.create.before": PluginTerminalCreateRequest;
  "command.run.before": PluginCommandRunRequest;
}

/** What a hook may return. An omitted `metadata` or `workspaceId` stays as it was. */
type PluginHookRequestResults = Omit<
  PluginHookRequests,
  "agent.open.before" | "agent.create.before"
> & {
  // Read-only fields added after the first SDK stay optional in a result; omitted means unchanged.
  "agent.open.before": Omit<
    PluginSessionOpenRequest,
    "metadata" | "background" | "capabilities"
  > & {
    readonly background?: boolean;
    metadata?: Readonly<Record<string, JsonValue>>;
    readonly capabilities?: PluginSessionOpenCapabilities;
  };
  "agent.create.before": Omit<PluginHookRequests["agent.create.before"], "workspaceId"> & {
    readonly workspaceId?: string | null;
  };
};

export type PluginHooks = {
  [Name in keyof PluginHookRequests]: {
    request: PluginHookRequests[Name];
    result: PluginHookRequestResults[Name];
  };
} & { [Name in keyof PluginHookEvents]: { payload: PluginHookEvents[Name] } } & {
  "worktree.create.after": { payload: { worktree: PluginHookWorktree } };
} & PluginHookChecks;

export type PluginHookPayload<Name extends keyof PluginHooks> = {
  [Key in keyof PluginHooks]: PluginHooks[Key] extends { request: infer Request }
    ? { request: Request }
    : PluginHooks[Key] extends { payload: infer Payload }
      ? Payload
      : never;
}[Name];
export type PluginHookResult<Name extends keyof PluginHooks> = {
  [Key in keyof PluginHooks]: PluginHooks[Key] extends { result: infer Result }
    ? Result | void
    : void;
}[Name];

type HookHandlers = {
  [Name in keyof PluginHooks]: (
    payload: PluginHookPayload<Name>,
    context: PluginHookContext,
  ) => Promise<PluginHookResult<Name>>;
};

export interface PluginLifecycleRegistration {
  addHook<Name extends keyof PluginHooks>(name: Name, handler: HookHandlers[Name]): () => void;
  /** @deprecated Use addHook with the renamed hook. Removed after 2027-04-30. */
  on<Name extends keyof PluginLifecycleEvents>(
    name: Name,
    handler: (
      event: PluginLifecycleEvents[Name],
      context: PluginHookContext,
    ) => void | Promise<void>,
  ): () => void;
  /** @deprecated Use addHook with the renamed hook. Removed after 2027-04-30. */
  before<Name extends keyof PluginBeforeRequests>(
    name: Name,
    handler: (
      input: { request: PluginBeforeRequests[Name] },
      context: PluginHookContext,
    ) => PluginBeforeResults[Name] | void | Promise<PluginBeforeResults[Name] | void>,
  ): () => void;
}

/** @internal Lifecycle policy shared by the daemon and plugin process. */
export const pluginHookRegistry = {
  "workspace.create.before": { waits: true },
  "workspace.create.after": { waits: false },
  "workspace.archive.before": { waits: true },
  "workspace.archive.after": { waits: false },
  "worktree.create.before": { waits: true },
  "worktree.create.after": { waits: true },
  "agent.create.before": { waits: true },
  "agent.create.after": { waits: false },
  "agent.open.before": { waits: true },
  "agent.close.after": { waits: false },
  "agent.archive.after": { waits: false },
  "agent.turn.before": { waits: false },
  "agent.turn.after": { waits: false },
  "agent.permission.before": { waits: true },
  "agent.permission.after": { waits: false },
  "agent.message.before": { waits: true },
  "terminal.create.before": { waits: true },
  "command.run.before": { waits: true },
  "access.admit.before": { waits: true },
  "access.admit.after": { waits: false },
  "access.policy.before": { waits: true },
  "access.invitation.before": { waits: true },
  "access.session.close.after": { waits: false },
  "access.account.change.after": { waits: false },
  "access.invitation.change.after": { waits: false },
  "access.policy.change.after": { waits: false },
  "access.denied.after": { waits: false },
} as const satisfies Record<keyof PluginHooks, { waits: boolean }>;

// COMPAT(pluginHookNames): added in v0.14, remove after 2027-04-30
const legacyEvents = {
  "workspace.created": "workspace.create.after",
  "workspace.archived": "workspace.archive.after",
  "agent.created": "agent.create.after",
  "agent.closed": "agent.close.after",
  "agent.archived": "agent.archive.after",
  "agent.turn_started": "agent.turn.before",
  "agent.turn_ended": "agent.turn.after",
  "agent.permission_requested": "agent.permission.before",
  "agent.permission_resolved": "agent.permission.after",
} as const;
const legacyRequests = {
  "workspace.create": "workspace.create.before",
  "agent.create": "agent.create.before",
  "agent.session_open": "agent.open.before",
} as const;
type PluginLegacyHookEventMap = PluginHookEvents & {
  "agent.permission.before": PluginHookChecks["agent.permission.before"]["payload"];
};
export type PluginLifecycleEvents = {
  [Name in keyof typeof legacyEvents]: PluginLegacyHookEventMap[(typeof legacyEvents)[Name]];
};
export type PluginBeforeRequests = {
  [Name in keyof typeof legacyRequests]: PluginHookRequests[(typeof legacyRequests)[Name]];
};
type PluginBeforeResults = {
  [Name in keyof typeof legacyRequests]: PluginHookRequestResults[(typeof legacyRequests)[Name]];
};

/** @internal SDK adapter for the daemon's hook registry. */
export function createLifecycleRegistration(
  register: (
    name: keyof PluginHooks,
    handler: (input: never, context: PluginHookContext) => unknown,
  ) => () => void,
): PluginLifecycleRegistration {
  const names = new Set<string>(Object.keys(pluginHookRegistry));
  return {
    addHook(name, handler) {
      if (!names.has(name)) throw new Error(`Unknown lifecycle hook: ${name}`);
      return register(name, handler);
    },
    on(name, handler) {
      if (!Object.hasOwn(legacyEvents, name)) throw new Error(`Unknown lifecycle event: ${name}`);
      return register(legacyEvents[name], handler);
    },
    before(name, handler) {
      if (!Object.hasOwn(legacyRequests, name)) throw new Error(`Unknown before hook: ${name}`);
      return register(legacyRequests[name], handler);
    },
  };
}
