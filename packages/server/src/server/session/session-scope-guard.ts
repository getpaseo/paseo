import nodePath from "node:path";
import type { AgentPersistenceHandle } from "@getpaseo/protocol/agent-types";
import type { PluginNotificationOpenTarget } from "@getpaseo/protocol/messages";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import {
  normalizeScopePath,
  type ProjectScopeTarget,
  type ScopedLocationTarget,
  type SessionAuthorization,
  type WorkspaceScopeTarget,
} from "../authorization/index.js";
import {
  expandTilde,
  isPathInsideRoot,
  looksLikeDefiniteWindowsPath,
  selfAndAncestors,
} from "../../utils/path.js";
import { expandUserPath, resolvePathFromBase } from "../path-utils.js";
import { compareWorkspaceAge } from "../workspace-registry.js";

export type ScheduleScopeTarget =
  | { readonly type: "agent"; readonly agentId: string }
  | { readonly type: "new-agent"; readonly cwd?: string; readonly workspaceId?: string };

/** Converts a protocol/service schedule target into the scope target checked across all RPCs. */
export function toScheduleScopeTarget(
  target:
    | { readonly type: "agent" | "self"; readonly agentId: string }
    | {
        readonly type: "new-agent";
        readonly config: { readonly cwd?: string; readonly workspaceId?: string };
      },
): ScheduleScopeTarget {
  return target.type === "new-agent"
    ? { type: "new-agent", cwd: target.config.cwd, workspaceId: target.config.workspaceId }
    : { type: "agent", agentId: target.agentId };
}

/** Narrow lookup surface supplied by `Session` so all scope checks share one ownership rule. */
export interface SessionScopeResolver {
  readonly authorization: SessionAuthorization;
  refresh(): Promise<void>;
  getWorkspace(workspaceId: string): WorkspaceScopeTarget | undefined;
  getAgent(agentId: string): Promise<ScopedLocationTarget | undefined>;
  getAgentSync(agentId: string): ScopedLocationTarget | undefined;
  getAgentsByHandle(handle: AgentPersistenceHandle): Promise<readonly ScopedLocationTarget[]>;
  listActiveWorkspaceIdsForProject(projectId: string): Promise<readonly string[]>;
  getTerminal(terminalId: string): ScopedLocationTarget | undefined;
  getScheduleTarget(scheduleId: string): Promise<ScheduleScopeTarget | undefined>;
  allowsProjectId(projectId: string): boolean;
  allowsWorkspaceId(workspaceId: string): boolean;
  allowsWorkspace(workspace: WorkspaceScopeTarget): boolean;
  allowsArchivedWorkspace(item: { workspaceId: string; projectId: string | null }): boolean;
  allowsProject(project: ProjectScopeTarget): boolean;
  allowsRawPath(candidatePath: string): boolean;
  allowsCwdAndOptionalRelative(cwd: string, relativePath?: string): boolean;
  /**
   * Whether the session may read this one file: any file in scope, or a saved attachment.
   * Attachments live outside every workspace and record no owner. Their names cannot be guessed or
   * listed, so naming one exactly is what grants the read.
   */
  allowsFileRead(cwd: string, relativePath?: string): boolean;
  allowsAgentId(agentId: string): Promise<boolean>;
  allowsAgentIdSync(agentId: string): boolean;
  allowsTerminalId(terminalId: string): boolean;
  allowsScheduleTarget(target: ScheduleScopeTarget): Promise<boolean>;
  allowsScheduleTargetSync(target: ScheduleScopeTarget): boolean;
  allowsLocationSync(target: ScopedLocationTarget): boolean;
}

export interface SessionScopeResolverDeps {
  readonly authorization: SessionAuthorization;
  isAttachmentFile(filePath: string): boolean;
  listProjects(): Promise<readonly ProjectScopeTarget[]>;
  /** The workspaces that can grant access: the active ones and the ones the scope names. */
  listWorkspaces(): Promise<readonly WorkspaceScopeTarget[]>;
  /**
   * Workspaces saved at one of these directories, archived ones included: an archived workspace
   * still owns its directory, which can put a path out of scope. Undefined when they cannot be
   * looked up, which denies whatever depends on knowing the owner.
   */
  peekWorkspacesAtSync(directories: readonly string[]): readonly WorkspaceScopeTarget[] | undefined;
  peekWorkspaceSync?(workspaceId: string): WorkspaceScopeTarget | undefined;
  getAgent(agentId: string): Promise<ScopedLocationTarget | undefined>;
  getAgentSync(agentId: string): ScopedLocationTarget | undefined;
  getAgentsByHandle(handle: AgentPersistenceHandle): Promise<readonly ScopedLocationTarget[]>;
  listActiveWorkspaceIdsForProject(projectId: string): Promise<readonly string[]>;
  getTerminal(terminalId: string): ScopedLocationTarget | undefined;
  getScheduleTarget(scheduleId: string): Promise<ScheduleScopeTarget | undefined>;
}

function bestMatchByPath<T>(
  items: Iterable<T>,
  getPath: (item: T) => string | null | undefined,
  candidatePath: string,
): T | undefined {
  const normalizedCandidate = normalizeScopePath(candidatePath);
  let best: T | undefined;
  let bestLen = -1;
  for (const item of items) {
    const raw = getPath(item);
    if (!raw) continue;
    const normalizedRoot = normalizeScopePath(raw);
    if (isPathInsideRoot(normalizedRoot, normalizedCandidate) && normalizedRoot.length > bestLen) {
      best = item;
      bestLen = normalizedRoot.length;
    }
  }
  return best;
}

/** The directories a workspace containing `candidatePath` can be saved at. */
function enclosingSpellings(candidatePath: string): string[] {
  const spelled = expandTilde(candidatePath);
  const absolute = looksLikeDefiniteWindowsPath(spelled) ? spelled : nodePath.resolve(spelled);
  return [...new Set([absolute, normalizeScopePath(spelled)].flatMap(selfAndAncestors))];
}

/** Creates the single shared ownership resolver used by requests, watches, downloads, and delivery. */
export function createSessionScopeResolver(deps: SessionScopeResolverDeps): SessionScopeResolver {
  const projects = new Map<string, ProjectScopeTarget>();
  const workspaces = new Map<string, WorkspaceScopeTarget>();
  const refresh = async (): Promise<void> => {
    if (!deps.authorization.hasScope()) return;
    const [nextProjects, nextWorkspaces] = await Promise.all([
      deps.listProjects(),
      deps.listWorkspaces(),
    ]);
    projects.clear();
    for (const project of nextProjects) projects.set(project.id, project);
    workspaces.clear();
    for (const workspace of nextWorkspaces) workspaces.set(workspace.id, workspace);
  };
  const getProject = (projectId: string) => projects.get(projectId);
  const getProjectForPath = (candidatePath: string) =>
    bestMatchByPath(projects.values(), (project) => project.path, candidatePath);
  const getWorkspace = (workspaceId: string) =>
    workspaces.get(workspaceId) ?? deps.peekWorkspaceSync?.(workspaceId);
  /** The workspace that owns `candidatePath`: null if none does, undefined if it cannot be told. */
  const getWorkspaceForPath = (candidatePath: string) => {
    const saved = deps.peekWorkspacesAtSync(enclosingSpellings(candidatePath));
    if (!saved) return undefined;
    const age = ({ id, createdAt = "" }: WorkspaceScopeTarget) => ({ workspaceId: id, createdAt });
    const oldestFirst = [...workspaces.values(), ...saved].sort((left, right) =>
      compareWorkspaceAge(age(left), age(right)),
    );
    return bestMatchByPath(oldestFirst, (workspace) => workspace.cwd, candidatePath) ?? null;
  };
  const withProjectWorkspaces = (project: ProjectScopeTarget): ProjectScopeTarget => {
    if (!deps.authorization.hasProjectOrWorkspaceConstraint()) return project;
    let hasAllowedWorkspace = false;
    for (const ws of workspaces.values()) {
      if (ws.projectId === project.id && deps.authorization.allowsWorkspace(ws)) {
        hasAllowedWorkspace = true;
        break;
      }
    }
    return { ...project, hasAllowedWorkspace };
  };
  const allowsProject = (project: ProjectScopeTarget): boolean =>
    deps.authorization.allowsProject(withProjectWorkspaces(project));
  const allowsProjectId = (projectId: string): boolean => {
    const project = getProject(projectId);
    return project !== undefined && allowsProject(project);
  };
  const allowsWorkspace = (workspace: WorkspaceScopeTarget): boolean =>
    deps.authorization.allowsWorkspace(workspace);
  const allowsArchivedWorkspace = (item: {
    workspaceId: string;
    projectId: string | null;
  }): boolean =>
    !deps.authorization.hasScope() ||
    allowsWorkspace({
      id: item.workspaceId,
      projectId: item.projectId,
      cwd: getWorkspace(item.workspaceId)?.cwd,
    });
  const allowsWorkspaceId = (workspaceId: string): boolean => {
    const workspace = getWorkspace(workspaceId);
    return workspace !== undefined && allowsWorkspace(workspace);
  };
  const allowsOwnedPath = (
    candidatePath: string,
    owner: WorkspaceScopeTarget | null | undefined,
  ): boolean => {
    if (owner === undefined) return false;
    if (owner) return allowsWorkspace(owner);
    const project = getProjectForPath(candidatePath);
    return project !== undefined && allowsProject(project);
  };
  const allowsRawPath = (candidatePath: string): boolean => {
    if (!deps.authorization.allowsPath(candidatePath)) return false;
    if (!deps.authorization.hasProjectOrWorkspaceConstraint()) return true;
    return allowsOwnedPath(candidatePath, getWorkspaceForPath(candidatePath));
  };
  const allowsCwdAndOptionalRelative = (cwd: string, relativePath?: string): boolean => {
    if (!deps.authorization.allowsPath(cwd)) return false;
    const constrained = deps.authorization.hasProjectOrWorkspaceConstraint();
    const ownerWs = constrained ? getWorkspaceForPath(cwd) : null;
    if (constrained && !allowsOwnedPath(cwd, ownerWs)) return false;
    if (relativePath === undefined || relativePath === "") return true;
    const resolved = nodePath.resolve(cwd, relativePath);
    if (!deps.authorization.allowsPath(resolved)) return false;
    if (!constrained) return true;
    const targetWs = getWorkspaceForPath(resolved);
    if (targetWs === undefined) return false;
    if (targetWs) return allowsWorkspace(targetWs);
    return ownerWs
      ? !nodePath.relative(nodePath.resolve(ownerWs.cwd ?? cwd), resolved).startsWith("..")
      : allowsRawPath(resolved);
  };
  const allowsFileRead = (cwd: string, relativePath?: string): boolean =>
    allowsCwdAndOptionalRelative(cwd, relativePath) ||
    deps.isAttachmentFile(resolvePathFromBase(expandUserPath(cwd), relativePath ?? "."));
  const resolveProjectIdForCwd = (cwd: string | undefined): string | null | undefined => {
    if (!cwd) return undefined;
    const owner = getWorkspaceForPath(cwd);
    if (owner === undefined) return undefined;
    return owner?.projectId ?? getProjectForPath(cwd)?.id;
  };
  const allowsLocationSync = (target: ScopedLocationTarget): boolean =>
    deps.authorization.allowsLocation({
      ...target,
      projectId:
        target.projectId ??
        (target.workspaceId ? getWorkspace(target.workspaceId)?.projectId : undefined) ??
        resolveProjectIdForCwd(target.cwd ?? undefined),
    });
  const allowsAgentId = async (agentId: string): Promise<boolean> => {
    const agent = await deps.getAgent(agentId);
    return agent !== undefined && allowsLocationSync(agent);
  };
  const allowsAgentIdSync = (agentId: string): boolean => {
    const agent = deps.getAgentSync(agentId);
    return agent !== undefined && allowsLocationSync(agent);
  };
  const allowsTerminalId = (terminalId: string): boolean => {
    const terminal = deps.getTerminal(terminalId);
    return terminal !== undefined && allowsLocationSync(terminal);
  };
  const allowsNewAgentScheduleTarget = (
    target: Extract<ScheduleScopeTarget, { type: "new-agent" }>,
  ): boolean =>
    target.workspaceId !== undefined
      ? !deps.authorization.hasScope() || allowsWorkspaceId(target.workspaceId)
      : target.cwd !== undefined && allowsRawPath(target.cwd);
  const allowsScheduleTarget = async (target: ScheduleScopeTarget): Promise<boolean> =>
    target.type === "agent" ? allowsAgentId(target.agentId) : allowsNewAgentScheduleTarget(target);
  const allowsScheduleTargetSync = (target: ScheduleScopeTarget): boolean =>
    target.type === "agent"
      ? allowsAgentIdSync(target.agentId)
      : allowsNewAgentScheduleTarget(target);
  return {
    authorization: deps.authorization,
    refresh,
    getWorkspace,
    getAgent: deps.getAgent,
    getAgentSync: deps.getAgentSync,
    getAgentsByHandle: deps.getAgentsByHandle,
    listActiveWorkspaceIdsForProject: deps.listActiveWorkspaceIdsForProject,
    getTerminal: deps.getTerminal,
    getScheduleTarget: deps.getScheduleTarget,
    allowsProjectId,
    allowsWorkspaceId,
    allowsWorkspace,
    allowsArchivedWorkspace,
    allowsProject,
    allowsRawPath,
    allowsCwdAndOptionalRelative,
    allowsFileRead,
    allowsAgentId,
    allowsAgentIdSync,
    allowsTerminalId,
    allowsScheduleTarget,
    allowsScheduleTargetSync,
    allowsLocationSync,
  };
}

export type ScopeCheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

const ALLOW: ScopeCheckResult = { allowed: true };
const deny = (reason: string): ScopeCheckResult => ({ allowed: false, reason });

type InboundOf<T extends SessionInboundMessage["type"]> = Extract<
  SessionInboundMessage,
  { type: T }
>;
type OutboundOf<T extends SessionOutboundMessage["type"]> = Extract<
  SessionOutboundMessage,
  { type: T }
>;

async function checkAllIds(
  ids: readonly string[],
  allow: (id: string) => boolean | Promise<boolean>,
  label: string,
): Promise<ScopeCheckResult> {
  for (const id of ids) {
    if (!(await allow(id))) return deny(`${label} ${id} is outside session scope`);
  }
  return ALLOW;
}

interface TypedLocationTarget {
  projectId?: string;
  workspaceId?: string;
  agentId?: string;
  parentAgentId?: string;
  callerAgentId?: string;
  terminalId?: string;
  cwd?: string;
  repoRoot?: string;
  worktreePath?: string;
  filePath?: string;
}

async function checkTypedLocation(
  target: TypedLocationTarget,
  ctx: SessionScopeResolver,
  requireTarget = false,
): Promise<ScopeCheckResult> {
  const fields: Array<
    readonly [string | undefined, (value: string) => boolean | Promise<boolean>, string]
  > = [
    [target.projectId, (id) => ctx.allowsProjectId(id), `Project ${target.projectId}`],
    [target.workspaceId, (id) => ctx.allowsWorkspaceId(id), `Workspace ${target.workspaceId}`],
    [target.terminalId, (id) => ctx.allowsTerminalId(id), `Terminal ${target.terminalId}`],
    ...[target.agentId, target.parentAgentId, target.callerAgentId].map(
      (id) => [id, (agentId: string) => ctx.allowsAgentId(agentId), `Agent ${id}`] as const,
    ),
    ...[target.cwd, target.repoRoot, target.worktreePath].map(
      (p) => [p, (candidate: string) => ctx.allowsRawPath(candidate), `Path ${p}`] as const,
    ),
  ];
  let hasAny = false;
  for (const [value, check, label] of fields) {
    if (!value) continue;
    hasAny = true;
    if (!(await check(value))) return deny(`${label} is outside session scope`);
  }
  if (
    target.filePath &&
    nodePath.isAbsolute(target.filePath) &&
    !ctx.allowsRawPath(target.filePath)
  ) {
    return deny(`Path ${target.filePath} is outside session scope`);
  }
  return requireTarget && !hasAny ? deny("Target is outside session scope") : ALLOW;
}

function checkFsRename(msg: InboundOf<"fs.entry.rename.request">, ctx: SessionScopeResolver) {
  const parentDir = nodePath.posix.dirname(msg.path);
  const nextRel = parentDir === "." ? msg.name : nodePath.posix.join(parentDir, msg.name);
  return ctx.allowsCwdAndOptionalRelative(msg.cwd, msg.path) &&
    ctx.allowsCwdAndOptionalRelative(msg.cwd, nextRel)
    ? ALLOW
    : deny("Filesystem path is outside session scope");
}

async function checkScheduleMessage(
  msg: InboundOf<
    | "schedule/create"
    | "schedule/inspect"
    | "schedule/logs"
    | "schedule/pause"
    | "schedule/resume"
    | "schedule/delete"
    | "schedule/run-once"
    | "schedule/update"
  >,
  ctx: SessionScopeResolver,
): Promise<ScopeCheckResult> {
  if (msg.type === "schedule/create") {
    return (await ctx.allowsScheduleTarget(toScheduleScopeTarget(msg.target)))
      ? ALLOW
      : deny("Schedule target is outside session scope");
  }
  const existing = await ctx.getScheduleTarget(msg.scheduleId);
  if (!existing || !(await ctx.allowsScheduleTarget(existing))) {
    return deny(`Schedule ${msg.scheduleId} is outside session scope`);
  }
  if (msg.type === "schedule/update" && msg.newAgentConfig) {
    const { workspaceId, cwd } = msg.newAgentConfig;
    if (typeof workspaceId === "string") {
      return (await ctx.allowsScheduleTarget({ type: "new-agent", workspaceId }))
        ? ALLOW
        : deny("Schedule target is outside session scope");
    }
    if (cwd && (workspaceId === null || existing.type !== "new-agent" || !existing.workspaceId)) {
      return ctx.allowsRawPath(cwd) ? ALLOW : deny(`Path ${cwd} is outside session scope`);
    }
  }
  return ALLOW;
}

async function checkResumeAgent(
  msg: InboundOf<"resume_agent_request">,
  ctx: SessionScopeResolver,
): Promise<ScopeCheckResult> {
  if (msg.overrides?.cwd && !ctx.allowsRawPath(msg.overrides.cwd)) {
    return deny(`Path ${msg.overrides.cwd} is outside session scope`);
  }
  const matches = msg.handle ? await ctx.getAgentsByHandle(msg.handle) : [];
  if (matches.length === 0 || matches.some((agent) => !ctx.allowsLocationSync(agent))) {
    return deny("Agent persistence handle is outside session scope");
  }
  return ALLOW;
}

type InboundChecker<T extends SessionInboundMessage["type"]> =
  | "unrestricted"
  /**
   * Unrestricted, and dispatched without waiting for a scope lookup. For a request that names
   * nothing a scope covers and is followed at once by binary frames that need it registered.
   */
  | "admit_on_arrival"
  | "deny_scoped"
  | ((
      msg: InboundOf<T>,
      ctx: SessionScopeResolver,
    ) => ScopeCheckResult | Promise<ScopeCheckResult>);

const loc = (msg: TypedLocationTarget, ctx: SessionScopeResolver) =>
  checkTypedLocation(msg, ctx, false);

const checkAgentCreate = (
  msg: InboundOf<"create_agent_request"> | InboundOf<"agent.create.request">,
  ctx: SessionScopeResolver,
) =>
  checkTypedLocation(
    { workspaceId: msg.workspaceId, cwd: msg.config.cwd, callerAgentId: msg.callerAgentId },
    ctx,
    true,
  );

const isTerminalVisible = (
  terminal: { id: string; cwd?: string },
  ctx: SessionScopeResolver,
  fallbackWorkspaceId?: string,
): boolean => {
  const resolved = ctx.getTerminal(terminal.id);
  return ctx.allowsLocationSync({
    workspaceId: resolved?.workspaceId ?? fallbackWorkspaceId,
    cwd: resolved?.cwd ?? terminal.cwd,
  });
};

const fsSingle = (msg: { cwd: string; path?: string }, ctx: SessionScopeResolver) =>
  ctx.allowsCwdAndOptionalRelative(msg.cwd, msg.path)
    ? ALLOW
    : deny("Filesystem path is outside session scope");

const fileRead = (msg: { cwd: string; path?: string }, ctx: SessionScopeResolver) =>
  ctx.allowsFileRead(msg.cwd, msg.path) ? ALLOW : deny("Filesystem path is outside session scope");

/** Compile-time exhaustive, schema-typed scope check table over every `SessionInboundMessage`. */
export const INBOUND_SCOPE_CHECKERS: {
  [T in SessionInboundMessage["type"]]: InboundChecker<T>;
} = {
  "access.status.get.request": "unrestricted",
  "access.policy.set.request": "unrestricted",
  "access.accounts.list.request": "unrestricted",
  "access.account.update.request": "unrestricted",
  "access.account.avatar.set.request": "unrestricted",
  "access.account.avatar.get.request": "unrestricted",
  "access.account.revoke.request": "unrestricted",
  "access.credential.revoke.request": "unrestricted",
  "access.invitation.create.request": "unrestricted",
  "access.invitation.list.request": "unrestricted",
  "access.invitation.revoke.request": "unrestricted",
  "access.account.upsert_external.request": "unrestricted",
  "access.session.evict.request": "unrestricted",
  "access.session.set_scope.request": "unrestricted",
  "hosts.list.request": "unrestricted",
  "hosts.add.request": "unrestricted",
  "hosts.update.request": "unrestricted",
  "hosts.remove.request": "unrestricted",
  "tunnel.providers.list.request": "unrestricted",
  "tunnel.exposures.list.request": "unrestricted",
  "tunnel.exposure.open.request": "unrestricted",
  "tunnel.exposure.close.request": "unrestricted",
  "mcp_server.get_status.request": "unrestricted",
  "mcp_server.configure.request": "unrestricted",
  "mcp_server.access.list.request": "unrestricted",
  "mcp_server.tokens.create.request": "unrestricted",
  "mcp_server.credentials.revoke.request": "unrestricted",
  "mcp_server.approvals.decide.request": "unrestricted",
  "mcp_server.approval_codes.create.request": "unrestricted",
  "hosts.link.open.request": "unrestricted",
  "hosts.link.ack.request": "unrestricted",
  "hosts.route.open.request": "unrestricted",
  "hosts.route.frame.request": "unrestricted",
  "hosts.route.close.request": "unrestricted",
  "authentication.list_sources.request": "unrestricted",
  "authentication.start.request": "unrestricted",
  "authentication.observe_attempt.request": "unrestricted",
  "authentication.input.request": "unrestricted",
  "authentication.cancel.request": "unrestricted",
  "authentication.disconnect.request": "unrestricted",
  "authentication.revoke.request": "unrestricted",
  abort_request: "unrestricted",
  "agent.config.apply.request": loc,
  "agent.detach.request": loc,
  "agent.fork_context.request": loc,
  "agent.provider_subagents.list.request": loc,
  "agent.provider_subagents.archive.request": loc,
  "agent.background_work.list.request": loc,
  "agent.background_work.stop.request": loc,
  "agent.queue.sync.request": (msg, ctx) => checkTypedLocation(msg.args, ctx, true),
  "agent.archive.sync.request": (msg, ctx) => checkTypedLocation(msg.args, ctx, true),
  "agent.queue.withdraw.request": loc,
  "agent.queue.promote.request": loc,
  "agent.provider_subagents.timeline.get.request": loc,
  "agent.provider.switch.request": loc,
  "agent.rewind.request": loc,
  "agent.skills.get_status.request": "unrestricted",
  "agent.skills.import_legacy_selection.request": "unrestricted",
  "agent.skills.reconcile.request": "unrestricted",
  "agent.skills.save_selection.request": "unrestricted",
  "agent.skills.uninstall.request": "unrestricted",
  "agent.timeline.search.request": loc,
  "agent.timeline.list_prompts.request": loc,
  "agent.timeline.append.request": loc,
  "browser.host.register.request": "unrestricted",
  "subscription.release.request": "unrestricted",
  "session.events.set_subscription.request": "unrestricted",
  "agent.timeline.set_subscription.request": (msg, ctx) =>
    checkAllIds(msg.agentIds, (id) => ctx.allowsAgentId(id), "Agent"),
  agent_permission_response: loc,
  "agent.unarchive.request": loc,
  archive_agent_request: loc,
  archive_workspace_request: loc,
  audio_played: "unrestricted",
  branch_suggestions_request: loc,
  "browser.automation.execute.response": "unrestricted",
  cancel_agent_request: loc,
  capture_terminal_request: loc,
  "chat/create": "unrestricted",
  "chat/delete": "unrestricted",
  "chat/inspect": "unrestricted",
  "chat/list": "unrestricted",
  "chat/post": "unrestricted",
  "chat/read": "unrestricted",
  "chat/wait": "unrestricted",
  "checkout.commits.file_diff.request": loc,
  "checkout.commits.list.request": loc,
  "checkout.worktrees.list.request": loc,
  "checkout.discard_changes.request": loc,
  "checkout.fetch.request": loc,
  "checkout.sync.request": loc,
  "checkout.forge.get_check_details.request": loc,
  "checkout.forge.set_auto_merge.request": loc,
  "checkout.github.get_check_details.request": loc,
  "checkout.github.set_auto_merge.request": loc,
  "checkout.refresh.request": loc,
  "checkout.rename_branch.request": loc,
  checkout_commit_request: loc,
  checkout_merge_from_base_request: loc,
  checkout_merge_request: loc,
  checkout_pr_create_request: loc,
  checkout_pr_merge_request: loc,
  checkout_pr_status_request: loc,
  checkout_pull_request: loc,
  checkout_push_request: loc,
  checkout_status_request: loc,
  checkout_switch_branch_request: loc,
  clear_agent_attention: (msg, ctx) =>
    checkAllIds(
      Array.isArray(msg.agentId) ? msg.agentId : [msg.agentId],
      (id) => ctx.allowsAgentId(id),
      "Agent",
    ),
  client_heartbeat: "unrestricted",
  close_items_request: async (msg, ctx) => {
    const agents = await checkAllIds(msg.agentIds, (id) => ctx.allowsAgentId(id), "Agent");
    if (!agents.allowed) return agents;
    return checkAllIds(msg.terminalIds, (id) => ctx.allowsTerminalId(id), "Terminal");
  },
  create_agent_request: checkAgentCreate,
  "agent.create.request": checkAgentCreate,
  // Enforced in Session.handleCreationSubscription once the snapshot is resolved.
  "creation.subscribe.request": "unrestricted",
  create_paseo_worktree_request: loc,
  create_terminal_request: (msg, ctx) =>
    checkTypedLocation(
      { workspaceId: msg.workspaceId, cwd: msg.cwd, agentId: msg.agentId },
      ctx,
      true,
    ),
  "daemon.auth.password.set.request": "unrestricted",
  "daemon.clients.list.request": "unrestricted",
  "daemon.config.reload.request": "unrestricted",
  "daemon.get_pairing_offer.request": "unrestricted",
  "daemon.get_status.request": "unrestricted",
  "daemon.tailscale.set.request": "unrestricted",
  "daemon.relay.set.request": "unrestricted",
  "daemon.update.request": "unrestricted",
  delete_agent_request: loc,
  // The report covers the whole host and ends with the daemon log, which names other workspaces.
  "diagnostics.request": "deny_scoped",
  dictation_stream_cancel: "unrestricted",
  dictation_stream_chunk: "unrestricted",
  dictation_stream_finish: "unrestricted",
  dictation_stream_start: "unrestricted",
  directory_suggestions_request: loc,
  fetch_agent_history_request: "unrestricted",
  fetch_agent_request: loc,
  fetch_agent_timeline_request: loc,
  fetch_agents_request: "unrestricted",
  fetch_recent_provider_sessions_request: loc,
  fetch_workspace_request: loc,
  fetch_workspaces_request: "unrestricted",
  "file.upload.request": "admit_on_arrival",
  file_download_token_request: fileRead,
  file_explorer_request: (msg, ctx) =>
    msg.mode === "file" ? fileRead(msg, ctx) : fsSingle(msg, ctx),
  "forge.search.request": loc,
  "fs.entry.create.request": (msg, ctx) => {
    const rel = msg.parentPath ? nodePath.join(msg.parentPath, msg.name) : msg.name;
    return fsSingle({ cwd: msg.cwd, path: rel }, ctx);
  },
  "fs.entry.delete.request": fsSingle,
  "fs.entry.duplicate.request": fsSingle,
  "fs.entry.rename.request": checkFsRename,
  "fs.file.subscribe.request": fileRead,
  "fs.file.unsubscribe.request": "unrestricted",
  "fs.file.write.request": fsSingle,
  get_daemon_config_request: "unrestricted",
  get_providers_snapshot_request: "unrestricted",
  github_search_request: loc,
  "hub.execution.agent.create.request": "unrestricted",
  "hub.execution.agent.validate.request": "unrestricted",
  "hub.execution.control.request": "unrestricted",
  "hub.management.daemon.connect.request": "unrestricted",
  "hub.management.daemon.disconnect.request": "unrestricted",
  "hub.management.daemon.get_status.request": "unrestricted",
  "hub.management.daemon.permissions.update.request": "unrestricted",
  "heartbeat.live.sync.request": "unrestricted",
  import_agent_request: (msg, ctx) => checkTypedLocation(msg, ctx, true),
  kill_terminal_request: loc,
  list_available_editors_request: "unrestricted",
  list_available_providers_request: "unrestricted",
  list_commands_request: "unrestricted",
  list_provider_features_request: "unrestricted",
  "provider.controls.list.request": "unrestricted",
  list_provider_models_request: "unrestricted",
  list_provider_modes_request: "unrestricted",
  list_terminals_request: loc,
  "loop/inspect": "unrestricted",
  "loop/list": "unrestricted",
  "loop/logs": "unrestricted",
  "loop/run": "unrestricted",
  "loop/stop": "unrestricted",
  "network.tunnel.create_ticket.request": "unrestricted",
  open_in_editor_request: loc,
  open_project_request: loc,
  paseo_worktree_archive_request: loc,
  paseo_worktree_list_request: loc,
  ping: "unrestricted",
  "plugin.catalog.get.request": "unrestricted",
  "plugin.directory.inspect.request": "unrestricted",
  "plugin.directory.install.request": "unrestricted",
  "plugin.disable.request": "unrestricted",
  "plugin.enable.request": "unrestricted",
  "plugin.list.request": "unrestricted",
  "plugin.logs.get.request": "unrestricted",
  "plugin.reload.request": "unrestricted",
  "plugin.remove.request": "unrestricted",
  "plugin.set_required.request": "unrestricted",
  "plugin.rpc.invoke.request": "unrestricted",
  "plugin.rpc.subscribe.request": "unrestricted",
  "plugin.source.install.request": "unrestricted",
  "plugin.source.status.request": "unrestricted",
  "plugin.registry.list.request": "unrestricted",
  "plugin.registry.get.request": "unrestricted",
  "plugin.source.update.request": "unrestricted",
  "plugin.source.update.preview.request": "unrestricted",
  "plugin.source.update.apply.request": "unrestricted",
  "project.add.request": loc,
  "project.create_directory.request": (msg, ctx) =>
    fsSingle({ cwd: msg.parentPath, path: msg.name }, ctx),
  "project.github.clone.request": (msg, ctx) =>
    ctx.allowsRawPath(msg.targetDirectory)
      ? ALLOW
      : deny("Clone target directory is outside session scope"),
  "project.icon.get.request": loc,
  "project.icon.set.request": loc,
  "project.list.request": "unrestricted",
  "project.suggestions.request": "unrestricted",
  "project.remove.request": async (msg, ctx) => {
    if (!ctx.allowsProjectId(msg.projectId)) {
      return deny(`Project ${msg.projectId} is outside session scope`);
    }
    const workspaceIds = await ctx.listActiveWorkspaceIdsForProject(msg.projectId);
    return checkAllIds(workspaceIds, (id) => ctx.allowsWorkspaceId(id), "Workspace");
  },
  "project.rename.request": loc,
  project_icon_request: loc,
  "provider.installation.inspect.request": "unrestricted",
  "provider.installation.check_updates.request": "unrestricted",
  "provider.installation.update.request": "unrestricted",
  "provider.installation.update.subscribe.request": "unrestricted",
  "provider.instance.secrets.set.request": "unrestricted",
  "provider.usage.list.request": "unrestricted",
  "usage.list_reports.request": loc,
  provider_diagnostic_request: "unrestricted",
  pull_request_timeline_request: loc,
  "push.unregister.request": "unrestricted",
  read_project_config_request: loc,
  refresh_agent_request: loc,
  refresh_providers_snapshot_request: "unrestricted",
  register_push_token: "unrestricted",
  restart_server_request: "unrestricted",
  resume_agent_request: checkResumeAgent,
  "schedule/create": checkScheduleMessage,
  "schedule/delete": checkScheduleMessage,
  "schedule/inspect": checkScheduleMessage,
  "schedule/list": "unrestricted",
  "schedule/logs": checkScheduleMessage,
  "schedule/pause": checkScheduleMessage,
  "schedule/resume": checkScheduleMessage,
  "schedule/run-once": checkScheduleMessage,
  "schedule/update": checkScheduleMessage,
  send_agent_message_request: loc,
  set_agent_feature_request: loc,
  set_agent_mode_request: loc,
  set_agent_model_request: loc,
  set_agent_thinking_request: loc,
  set_daemon_config_request: "unrestricted",
  "speech.local_models.list.request": "unrestricted",
  "speech.local_models.download.request": "unrestricted",
  "speech.local_models.delete.request": "unrestricted",
  set_voice_mode: loc,
  shutdown_server_request: "unrestricted",
  start_workspace_script_request: loc,
  stash_list_request: loc,
  stash_pop_request: loc,
  stash_save_request: loc,
  "checkout.diff.get.request": loc,
  "diff.subscribe.request": loc,
  "diff.unsubscribe.request": "unrestricted",
  subscribe_checkout_diff_request: loc,
  subscribe_terminal_request: loc,
  subscribe_terminals_request: loc,
  "terminal.rename.request": loc,
  terminal_input: loc,
  unsubscribe_checkout_diff_request: "unrestricted",
  unsubscribe_terminal_request: "unrestricted",
  unsubscribe_terminals_request: loc,
  update_agent_request: loc,
  validate_branch_request: loc,
  voice_audio_chunk: "unrestricted",
  wait_for_finish_request: loc,
  "workspace.clear_attention.request": (msg, ctx) =>
    checkAllIds(
      Array.isArray(msg.workspaceId) ? msg.workspaceId : [msg.workspaceId],
      (id) => ctx.allowsWorkspaceId(id),
      "Workspace",
    ),
  "workspace.mark_unread.request": loc,
  "workspace.create.request": async (msg, ctx) => {
    if (msg.callerAgentId && !(await ctx.allowsAgentId(msg.callerAgentId))) {
      return deny(`Agent ${msg.callerAgentId} is outside session scope`);
    }
    if (msg.source.kind === "managed_directory") {
      return deny("Managed directory workspace creation is not allowed under a scoped session");
    }
    return checkTypedLocation(
      {
        projectId: msg.source.projectId,
        cwd: msg.source.kind === "directory" ? msg.source.path : msg.source.cwd,
      },
      ctx,
      true,
    );
  },
  "workspace.github.search_repositories.request": "unrestricted",
  "workspace.label.assignment.set.request": loc,
  "workspace.label.delete.inspect.request": "unrestricted",
  "workspace.label.delete.request": "unrestricted",
  "workspace.label.list.request": "unrestricted",
  "workspace.label.update.request": "unrestricted",
  "agent.metadata.update.request": loc,
  "workspace.metadata.update.request": loc,
  "workspace.pin.set.request": loc,
  "workspace.base_branch.set.request": loc,
  "workspace.recovery.inspect.request": loc,
  "workspace.archive.inspect.request": (msg, ctx) =>
    checkAllIds(msg.workspaceIds, (id) => ctx.allowsWorkspaceId(id), "Workspace"),
  "workspace.archive.list.request": "unrestricted",
  "workspace.archive.sync.request": "unrestricted",
  "workspace.recovery.restore.request": loc,
  "workspace.archive.undo.request": loc,
  "workspace.script.list.request": loc,
  "workspace.script.start.request": loc,
  "workspace.script.stop.request": loc,
  "workspace.script.tunnel.open.request": loc,
  "workspace.script.tunnel.close.request": loc,
  "workspace.title.set.request": loc,
  workspace_setup_status_request: loc,
  "workspace.setup.subscribe.request": loc,
  "workspace.setup.run.request": loc,
  write_project_config_request: loc,
};

/** Whether a message must wait for a scope check before it is dispatched. */
export function needsScopeCheck(msg: SessionInboundMessage): boolean {
  return INBOUND_SCOPE_CHECKERS[msg.type] !== "admit_on_arrival";
}

/** Checks an inbound message against its schema-typed policy in {@link INBOUND_SCOPE_CHECKERS}. */
export async function checkInboundScope(
  msg: SessionInboundMessage,
  ctx: SessionScopeResolver,
): Promise<ScopeCheckResult> {
  if (!ctx.authorization.hasScope()) return ALLOW;
  const checker = INBOUND_SCOPE_CHECKERS[msg.type] as
    | "unrestricted"
    | "admit_on_arrival"
    | "deny_scoped"
    | ((
        m: SessionInboundMessage,
        c: SessionScopeResolver,
      ) => ScopeCheckResult | Promise<ScopeCheckResult>);
  if (typeof checker === "string") {
    return checker === "deny_scoped"
      ? deny("Operation is not allowed under a scoped session")
      : ALLOW;
  }
  return checker(msg, ctx);
}

/** Checks whether a `CreationSnapshot` (workspace or agent) falls inside session scope. */
export function allowsCreationSnapshot(
  snapshot: OutboundOf<"creation.subscribe.response">["payload"]["snapshot"],
  ctx: SessionScopeResolver,
): boolean {
  if (!ctx.authorization.hasScope()) return true;
  if (!snapshot) return false;
  if (snapshot.workspace) {
    return ctx.allowsWorkspace({
      id: snapshot.workspace.id,
      projectId: snapshot.workspace.projectId,
      cwd: snapshot.workspace.workspaceDirectory,
    });
  }
  if (snapshot.agent) {
    return ctx.allowsLocationSync({
      workspaceId: snapshot.agent.workspaceId,
      cwd: snapshot.agent.cwd,
    });
  }
  if (snapshot.workspaceId) return ctx.allowsWorkspaceId(snapshot.workspaceId);
  if (snapshot.agentId) return ctx.allowsAgentIdSync(snapshot.agentId);
  return false;
}

type OutboundFilter<T extends SessionOutboundMessage["type"]> = (
  msg: OutboundOf<T>,
  ctx: SessionScopeResolver,
) => SessionOutboundMessage | null;

const filterByAgentId = (
  msg: { payload: { agentId: string } },
  ctx: SessionScopeResolver,
): SessionOutboundMessage | null =>
  ctx.allowsAgentIdSync(msg.payload.agentId) ? (msg as SessionOutboundMessage) : null;

const filterAgentList = <
  T extends OutboundOf<"fetch_agents_response"> | OutboundOf<"fetch_agent_history_response">,
>(
  msg: T,
  ctx: SessionScopeResolver,
): T => ({
  ...msg,
  payload: {
    ...msg.payload,
    entries: msg.payload.entries.filter((entry) =>
      ctx.allowsLocationSync({ workspaceId: entry.agent.workspaceId, cwd: entry.agent.cwd }),
    ),
  },
});

/**
 * A plugin notification belongs to what it opens. One that opens neither an agent nor a workspace is
 * about the whole host, which a scoped session does not have.
 */
function allowsNotificationTarget(
  open: PluginNotificationOpenTarget | undefined,
  ctx: SessionScopeResolver,
): boolean {
  if (open?.type === "agent" && "agentId" in open) return ctx.allowsAgentIdSync(open.agentId);
  if (open?.type === "workspace" && "workspaceId" in open) {
    return ctx.allowsWorkspaceId(open.workspaceId);
  }
  return false;
}

type OutboundScopePolicy<T extends SessionOutboundMessage["type"]> =
  | "unrestricted"
  | "handled_elsewhere"
  | OutboundFilter<T>;

const OUTBOUND_FILTERS: {
  [T in SessionOutboundMessage["type"]]: OutboundScopePolicy<T>;
} = {
  "access.account.avatar.get.response": "unrestricted",
  "access.account.avatar.set.response": "unrestricted",
  "access.account.revoke.response": "unrestricted",
  "access.account.update.response": "unrestricted",
  "access.account.upsert_external.response": "unrestricted",
  "access.accounts.changed": "unrestricted",
  "access.accounts.list.response": "unrestricted",
  "access.credential.revoke.response": "unrestricted",
  "access.invitation.create.response": "unrestricted",
  "access.invitation.list.response": "unrestricted",
  "access.invitation.revoke.response": "unrestricted",
  "access.policy.set.response": "unrestricted",
  "access.session.evict.response": "unrestricted",
  "access.session.set_scope.response": "unrestricted",
  "access.status.get.response": "unrestricted",
  activity_log: "unrestricted",
  "agent.archive.sync.response": "handled_elsewhere",
  "agent.archive.update": "handled_elsewhere",
  "agent.background_work.list.response": "unrestricted",
  "agent.background_work.stop.response": "unrestricted",
  "agent.background_work.update": filterByAgentId,
  "agent.config.apply.response": "unrestricted",
  "agent.create.response": "unrestricted",
  "agent.create.update": (msg, ctx) => (allowsCreationSnapshot(msg.payload, ctx) ? msg : null),
  "agent.detach.response": "unrestricted",
  "agent.fork_context.response": "unrestricted",
  "agent.metadata.update.response": "unrestricted",
  "agent.provider.switch.response": "unrestricted",
  "agent.provider_subagents.archive.response": "unrestricted",
  "agent.provider_subagents.list.response": "unrestricted",
  "agent.provider_subagents.timeline.get.response": "unrestricted",
  "agent.provider_subagents.update": (msg, ctx) => {
    const parentAgentId =
      msg.payload.kind === "upsert"
        ? msg.payload.subagent.parentAgentId
        : msg.payload.parentAgentId;
    return ctx.allowsAgentIdSync(parentAgentId) ? msg : null;
  },
  "agent.queue.promote.response": "unrestricted",
  "agent.queue.sync.response": "handled_elsewhere",
  "agent.queue.update": "handled_elsewhere",
  "agent.queue.withdraw.response": "unrestricted",
  "agent.rewind.response": "unrestricted",
  "agent.skills.get_status.response": "unrestricted",
  "agent.skills.import_legacy_selection.response": "unrestricted",
  "agent.skills.reconcile.response": "unrestricted",
  "agent.skills.save_selection.response": "unrestricted",
  "agent.skills.uninstall.response": "unrestricted",
  "agent.timeline.append.response": "unrestricted",
  "agent.timeline.list_prompts.response": "unrestricted",
  "agent.timeline.replacement": filterByAgentId,
  "agent.timeline.rewind": filterByAgentId,
  "agent.timeline.search.response": "unrestricted",
  "agent.timeline.set_subscription.response": "unrestricted",
  "agent.unarchive.response": "unrestricted",
  agent_archived: filterByAgentId,
  agent_attention_required: filterByAgentId,
  agent_deleted: filterByAgentId,
  agent_permission_request: filterByAgentId,
  agent_permission_resolved: filterByAgentId,
  agent_status: (msg, ctx) =>
    ctx.allowsLocationSync({ workspaceId: msg.payload.info.workspaceId, cwd: msg.payload.info.cwd })
      ? msg
      : null,
  agent_stream: filterByAgentId,
  agent_update: (msg, ctx) => {
    const allowed =
      msg.payload.kind === "upsert"
        ? ctx.allowsLocationSync({
            workspaceId: msg.payload.agent.workspaceId,
            cwd: msg.payload.agent.cwd,
          })
        : ctx.allowsAgentIdSync(msg.payload.agentId);
    return allowed ? msg : null;
  },
  archive_workspace_response: "unrestricted",
  artifact: "unrestricted",
  assistant_chunk: "unrestricted",
  audio_output: "unrestricted",
  "authentication.attempt.update": "unrestricted",
  "authentication.cancel.response": "unrestricted",
  "authentication.disconnect.response": "unrestricted",
  "authentication.input.response": "unrestricted",
  "authentication.list_sources.response": "unrestricted",
  "authentication.observe_attempt.response": "unrestricted",
  "authentication.revoke.response": "unrestricted",
  "authentication.sources.update": "unrestricted",
  "authentication.start.response": "unrestricted",
  branch_suggestions_response: "unrestricted",
  "browser.automation.execute.request": "unrestricted",
  "browser.host.register.response": "unrestricted",
  cancel_agent_response: "unrestricted",
  capture_terminal_response: "unrestricted",
  "chat/create/response": "unrestricted",
  "chat/delete/response": "unrestricted",
  "chat/inspect/response": "unrestricted",
  "chat/list/response": "unrestricted",
  "chat/post/response": "unrestricted",
  "chat/read/response": "unrestricted",
  "chat/wait/response": "unrestricted",
  "checkout.commits.file_diff.response": "unrestricted",
  "checkout.commits.list.response": "unrestricted",
  "checkout.diff.get.response": "unrestricted",
  "checkout.discard_changes.response": "unrestricted",
  "checkout.fetch.response": "unrestricted",
  "checkout.sync.response": "unrestricted",
  "checkout.forge.get_check_details.response": "unrestricted",
  "checkout.forge.set_auto_merge.response": "unrestricted",
  "checkout.github.get_check_details.response": "unrestricted",
  "checkout.github.set_auto_merge.response": "unrestricted",
  "checkout.refresh.response": "unrestricted",
  "checkout.rename_branch.response": "unrestricted",
  "checkout.worktrees.list.response": (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      worktrees: msg.payload.worktrees.filter((wt) => ctx.allowsRawPath(wt.path)),
    },
  }),
  checkout_commit_response: "unrestricted",
  checkout_diff_update: (msg, ctx) => (ctx.allowsRawPath(msg.payload.cwd) ? msg : null),
  checkout_merge_from_base_response: "unrestricted",
  checkout_merge_response: "unrestricted",
  checkout_pr_create_response: "unrestricted",
  checkout_pr_merge_response: "unrestricted",
  checkout_pr_status_response: "unrestricted",
  checkout_pull_response: "unrestricted",
  checkout_push_response: "unrestricted",
  checkout_status_response: "unrestricted",
  checkout_status_update: (msg, ctx) => (ctx.allowsRawPath(msg.payload.cwd) ? msg : null),
  checkout_switch_branch_response: "unrestricted",
  clear_agent_attention_response: "unrestricted",
  close_items_response: "unrestricted",
  create_paseo_worktree_response: "unrestricted",
  create_terminal_response: "unrestricted",
  "creation.subscribe.response": (msg, ctx) =>
    msg.payload.snapshot === null || allowsCreationSnapshot(msg.payload.snapshot, ctx)
      ? msg
      : { ...msg, payload: { ...msg.payload, snapshot: null } },
  "daemon.auth.password.set.response": "unrestricted",
  "daemon.clients.changed": "unrestricted",
  "daemon.clients.list.response": "unrestricted",
  "daemon.config.reload.response": "unrestricted",
  "daemon.get_pairing_offer.response": "unrestricted",
  "daemon.get_status.response": "unrestricted",
  "daemon.tailscale.set.response": "unrestricted",
  "daemon.relay.set.response": "unrestricted",
  "daemon.update.progress": "unrestricted",
  "daemon.update.response": "unrestricted",
  "diagnostics.response": "unrestricted",
  dictation_stream_ack: "unrestricted",
  dictation_stream_error: "unrestricted",
  dictation_stream_final: "unrestricted",
  dictation_stream_finish_accepted: "unrestricted",
  dictation_stream_partial: "unrestricted",
  "diff.subscribe.response": "unrestricted",
  directory_suggestions_response: "handled_elsewhere",
  fetch_agent_history_response: filterAgentList,
  fetch_agent_response: "unrestricted",
  fetch_agent_timeline_response: "unrestricted",
  fetch_agents_response: filterAgentList,
  fetch_recent_provider_sessions_response: (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      entries: msg.payload.entries.filter((entry) => ctx.allowsRawPath(entry.cwd)),
    },
  }),
  fetch_workspace_response: "unrestricted",
  fetch_workspaces_response: (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      entries: msg.payload.entries.filter((workspace) =>
        ctx.allowsWorkspace({
          id: workspace.id,
          projectId: workspace.projectId,
          cwd: workspace.workspaceDirectory,
        }),
      ),
      emptyProjects: msg.payload.emptyProjects.filter((project) =>
        ctx.allowsProject({ id: project.projectId, path: project.projectRootPath }),
      ),
    },
  }),
  "file.upload.response": "unrestricted",
  file_download_token_response: "unrestricted",
  file_explorer_response: "unrestricted",
  "forge.search.response": "unrestricted",
  "fs.entry.create.response": "unrestricted",
  "fs.entry.delete.response": "unrestricted",
  "fs.entry.duplicate.response": "unrestricted",
  "fs.entry.rename.response": "unrestricted",
  "fs.file.subscribe.response": "unrestricted",
  "fs.file.unsubscribe.response": "unrestricted",
  "fs.file.update": (msg, ctx) =>
    ctx.allowsCwdAndOptionalRelative(msg.payload.version.cwd, msg.payload.version.path)
      ? msg
      : null,
  "fs.file.write.response": "unrestricted",
  get_daemon_config_response: "unrestricted",
  get_providers_snapshot_response: "unrestricted",
  github_search_response: "unrestricted",
  "hosts.add.response": "unrestricted",
  "hosts.changed": "unrestricted",
  "hosts.link.open.response": "unrestricted",
  "hosts.list.response": "unrestricted",
  "hosts.remove.response": "unrestricted",
  "hosts.route.closed": "unrestricted",
  "hosts.route.frame": "unrestricted",
  "hosts.route.open.response": "unrestricted",
  "hosts.update.response": "unrestricted",
  "heartbeat.live.sync.response": "handled_elsewhere",
  "heartbeat.live.update": "handled_elsewhere",
  "hub.execution.agent.create.response": "unrestricted",
  "hub.execution.agent.stream": filterByAgentId,
  "hub.execution.agent.update": filterByAgentId,
  "hub.execution.agent.validate.response": "unrestricted",
  "hub.execution.control.response": "unrestricted",
  "hub.management.daemon.connect.response": "unrestricted",
  "hub.management.daemon.disconnect.response": "unrestricted",
  "hub.management.daemon.get_status.response": "unrestricted",
  "hub.management.daemon.permissions.update.response": "unrestricted",
  kill_terminal_response: "unrestricted",
  list_available_editors_response: "unrestricted",
  list_available_providers_response: "unrestricted",
  list_commands_response: "unrestricted",
  list_provider_features_response: "unrestricted",
  list_provider_models_response: "unrestricted",
  list_provider_modes_response: "unrestricted",
  list_terminals_response: (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      terminals: msg.payload.terminals.filter((terminal) => isTerminalVisible(terminal, ctx)),
    },
  }),
  "loop/inspect/response": "unrestricted",
  "loop/list/response": "unrestricted",
  "loop/logs/response": "unrestricted",
  "loop/run/response": "unrestricted",
  "loop/stop/response": "unrestricted",
  "mcp_server.access.changed": "unrestricted",
  "mcp_server.access.list.response": "unrestricted",
  "mcp_server.approval_codes.create.response": "unrestricted",
  "mcp_server.approvals.decide.response": "unrestricted",
  "mcp_server.configure.response": "unrestricted",
  "mcp_server.credentials.revoke.response": "unrestricted",
  "mcp_server.get_status.response": "unrestricted",
  "mcp_server.status.changed": "unrestricted",
  "mcp_server.tokens.create.response": "unrestricted",
  "network.tunnel.create_ticket.response": "unrestricted",
  open_in_editor_response: "unrestricted",
  open_project_response: "unrestricted",
  paseo_worktree_archive_response: "unrestricted",
  paseo_worktree_list_response: (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      worktrees: msg.payload.worktrees.filter((wt) => ctx.allowsRawPath(wt.worktreePath)),
    },
  }),
  "plugin.catalog.get.response": "unrestricted",
  "plugin.directory.inspect.response": "unrestricted",
  "plugin.directory.install.response": "unrestricted",
  "plugin.disable.response": "unrestricted",
  "plugin.enable.response": "unrestricted",
  "plugin.list.response": "unrestricted",
  "plugin.logs.get.response": "unrestricted",
  "plugin.notification": (msg, ctx) =>
    allowsNotificationTarget(msg.payload.open, ctx) ? msg : null,
  "plugin.registry.get.response": "unrestricted",
  "plugin.registry.list.response": "unrestricted",
  "plugin.reload.response": "unrestricted",
  "plugin.remove.response": "unrestricted",
  "plugin.rpc.closed": "unrestricted",
  "plugin.rpc.event": "unrestricted",
  "plugin.rpc.invoke.response": "unrestricted",
  "plugin.rpc.subscribe.response": "unrestricted",
  "plugin.set_required.response": "unrestricted",
  "plugin.source.install.response": "unrestricted",
  "plugin.source.status.response": "unrestricted",
  "plugin.source.update.apply.response": "unrestricted",
  "plugin.source.update.preview.response": "unrestricted",
  "plugin.source.update.response": "unrestricted",
  pong: "unrestricted",
  "project.add.response": "unrestricted",
  "project.create_directory.response": "unrestricted",
  "project.github.clone.response": "unrestricted",
  "project.icon.get.response": "unrestricted",
  "project.icon.set.response": "unrestricted",
  "project.list.response": (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      projects: msg.payload.projects.filter((project) =>
        ctx.allowsProject({ id: project.projectId, path: project.projectRootPath }),
      ),
    },
  }),
  "project.remove.response": "unrestricted",
  "project.rename.response": "unrestricted",
  "project.suggestions.response": (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      suggestions: msg.payload.suggestions.filter((suggestion) =>
        ctx.allowsRawPath(suggestion.rootPath),
      ),
    },
  }),
  "project.update": (msg, ctx) => {
    const allowed =
      msg.payload.kind === "upsert"
        ? ctx.allowsProject({
            id: msg.payload.project.projectId,
            path: msg.payload.project.projectRootPath,
          })
        : ctx.allowsProjectId(msg.payload.projectId);
    return allowed ? msg : null;
  },
  project_icon_response: "unrestricted",
  "provider.controls.list.response": "unrestricted",
  "provider.installation.check_updates.response": "unrestricted",
  "provider.installation.inspect.response": "unrestricted",
  "provider.installation.update.cleared": "unrestricted",
  "provider.installation.update.progress": "unrestricted",
  "provider.installation.update.response": "unrestricted",
  "provider.installation.update.subscribe.response": "unrestricted",
  "provider.instance.secrets.set.response": "unrestricted",
  "provider.usage.list.response": "unrestricted",
  provider_diagnostic_response: "unrestricted",
  providers_snapshot_update: "unrestricted",
  pull_request_timeline_response: "unrestricted",
  "push.unregister.response": "unrestricted",
  read_project_config_response: "unrestricted",
  refresh_providers_snapshot_response: "unrestricted",
  rpc_error: "unrestricted",
  "schedule/create/response": "unrestricted",
  "schedule/delete/response": "unrestricted",
  "schedule/inspect/response": "unrestricted",
  "schedule/list/response": (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      schedules: msg.payload.schedules.filter((schedule) =>
        ctx.allowsScheduleTargetSync(toScheduleScopeTarget(schedule.target)),
      ),
    },
  }),
  "schedule/logs/response": "unrestricted",
  "schedule/pause/response": "unrestricted",
  "schedule/resume/response": "unrestricted",
  "schedule/run-once/response": "unrestricted",
  "schedule/update/response": "unrestricted",
  script_status_update: (msg, ctx) => (ctx.allowsWorkspaceId(msg.payload.workspaceId) ? msg : null),
  send_agent_message_response: "unrestricted",
  "session.events.set_subscription.response": "unrestricted",
  set_agent_feature_response: "unrestricted",
  set_agent_mode_response: "unrestricted",
  set_agent_model_response: "unrestricted",
  set_agent_thinking_response: "unrestricted",
  set_daemon_config_response: "unrestricted",
  set_voice_mode_response: "unrestricted",
  "speech.local_models.delete.response": "unrestricted",
  "speech.local_models.download.response": "unrestricted",
  "speech.local_models.list.response": "unrestricted",
  start_workspace_script_response: "unrestricted",
  stash_list_response: "unrestricted",
  stash_pop_response: "unrestricted",
  stash_save_response: "unrestricted",
  status: "unrestricted",
  subscribe_checkout_diff_response: "unrestricted",
  subscribe_terminal_response: "unrestricted",
  "subscription.release.response": "unrestricted",
  "terminal.rename.response": "unrestricted",
  terminal_attention_required: (msg, ctx) =>
    ctx.allowsLocationSync({ workspaceId: msg.payload.workspaceId, cwd: msg.payload.cwd })
      ? msg
      : null,
  // Emitted exclusively through stream.owner, whose captured terminal allow() predicate runs even after worker cleanup removes the terminal record.
  terminal_stream_exit: "handled_elsewhere",
  terminals_changed: (msg, ctx) => {
    const workspaceId = msg.payload.workspaceId;
    if (workspaceId && !ctx.allowsWorkspaceId(workspaceId)) return null;
    return {
      ...msg,
      payload: {
        ...msg.payload,
        terminals: msg.payload.terminals.filter((terminal) =>
          isTerminalVisible(terminal, ctx, workspaceId),
        ),
      },
    };
  },
  transcription_result: "unrestricted",
  "tunnel.exposure.changed": "unrestricted",
  "tunnel.exposure.close.response": "unrestricted",
  "tunnel.exposure.open.response": "unrestricted",
  "tunnel.exposures.list.response": "unrestricted",
  "tunnel.providers.list.response": "unrestricted",
  update_agent_response: "unrestricted",
  "usage.list_reports.response": "unrestricted",
  "usage.list_reports.update": "unrestricted",
  validate_branch_response: "unrestricted",
  voice_input_state: "unrestricted",
  wait_for_finish_response: "unrestricted",
  "workspace.archive.inspect.response": "unrestricted",
  "workspace.archive.list.response": (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      workspaces: msg.payload.workspaces.filter((ws) => ctx.allowsArchivedWorkspace(ws)),
    },
  }),
  "workspace.archive.sync.response": "handled_elsewhere",
  "workspace.archive.undo.response": "unrestricted",
  "workspace.archive.update": "handled_elsewhere",
  "workspace.base_branch.set.response": "unrestricted",
  "workspace.clear_attention.response": "unrestricted",
  "workspace.create.response": "unrestricted",
  "workspace.create.update": (msg, ctx) => (allowsCreationSnapshot(msg.payload, ctx) ? msg : null),
  "workspace.github.search_repositories.response": "unrestricted",
  "workspace.label.assignment.set.response": "unrestricted",
  "workspace.label.delete.inspect.response": "unrestricted",
  "workspace.label.delete.response": "unrestricted",
  "workspace.label.list.response": "unrestricted",
  "workspace.label.update": "unrestricted",
  "workspace.label.update.response": "unrestricted",
  "workspace.mark_unread.response": "unrestricted",
  "workspace.metadata.update.response": "unrestricted",
  "workspace.pin.set.response": "unrestricted",
  "workspace.recovery.inspect.response": "unrestricted",
  "workspace.recovery.restore.response": "unrestricted",
  "workspace.script.list.response": "unrestricted",
  "workspace.script.start.response": "unrestricted",
  "workspace.script.stop.response": "unrestricted",
  "workspace.script.tunnel.close.response": "unrestricted",
  "workspace.script.tunnel.open.response": "unrestricted",
  "workspace.setup.run.response": "unrestricted",
  "workspace.setup.subscribe.response": "unrestricted",
  "workspace.title.set.response": "unrestricted",
  workspace_setup_progress: (msg, ctx) =>
    ctx.allowsWorkspaceId(msg.payload.workspaceId) ? msg : null,
  workspace_setup_status_response: "unrestricted",
  workspace_update: (msg, ctx) => {
    const allowed =
      msg.payload.kind === "upsert"
        ? ctx.allowsWorkspace({
            id: msg.payload.workspace.id,
            projectId: msg.payload.workspace.projectId,
            cwd: msg.payload.workspace.workspaceDirectory,
          })
        : ctx.allowsWorkspaceId(msg.payload.id);
    return allowed ? msg : null;
  },
  write_project_config_response: "unrestricted",
};

/**
 * Projects or drops an outbound message in one place before delivery using typed payload shapes.
 * `directory_suggestions_response` filters relative/absolute entries against `searchRoot` inside
 * `handleDirectorySuggestionsRequest`; sync streams project per-item in `handleSyncRequest`.
 */
export function filterOutboundScope(
  msg: SessionOutboundMessage,
  ctx: SessionScopeResolver,
): SessionOutboundMessage | null {
  if (!ctx.authorization.hasScope()) return msg;
  const handler = OUTBOUND_FILTERS[msg.type] as
    | "unrestricted"
    | "handled_elsewhere"
    | ((m: SessionOutboundMessage, c: SessionScopeResolver) => SessionOutboundMessage | null);
  return typeof handler === "string" ? msg : handler(msg, ctx);
}

/** Whether a login may hear of an event at all: its permissions and its scope both allow it. */
export function mayReceiveEvent(event: SessionOutboundMessage, ctx: SessionScopeResolver): boolean {
  return ctx.authorization.allowsOutbound(event) && filterOutboundScope(event, ctx) !== null;
}
