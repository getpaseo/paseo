import nodePath from "node:path";
import type { AgentPersistenceHandle } from "@getpaseo/protocol/agent-types";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import type {
  ProjectScopeTarget,
  ScopedLocationTarget,
  SessionAuthorization,
  WorkspaceScopeTarget,
} from "../authorization/index.js";

export type ScheduleScopeTarget =
  | { readonly type: "agent"; readonly agentId: string }
  | { readonly type: "new-agent"; readonly cwd: string };

/** Narrow lookup surface supplied by `Session` so all scope checks share one ownership rule. */
export interface SessionScopeResolver {
  readonly authorization: SessionAuthorization;
  getProject(projectId: string): ProjectScopeTarget | undefined;
  getProjectForPath(candidatePath: string): ProjectScopeTarget | undefined;
  getWorkspace(workspaceId: string): WorkspaceScopeTarget | undefined;
  getWorkspaceForPath(candidatePath: string): WorkspaceScopeTarget | undefined;
  getAgent(agentId: string): Promise<ScopedLocationTarget | undefined>;
  getAgentSync(agentId: string): ScopedLocationTarget | undefined;
  getAgentByHandle(handle: AgentPersistenceHandle): Promise<ScopedLocationTarget | undefined>;
  getTerminal(terminalId: string): ScopedLocationTarget | undefined;
  getScheduleTarget(scheduleId: string): Promise<ScheduleScopeTarget | undefined>;
  listWorkspaceIdsForProject(projectId: string): readonly string[];
  allowsProjectId(projectId: string): boolean;
  allowsWorkspaceId(workspaceId: string): boolean;
  allowsWorkspace(workspace: WorkspaceScopeTarget): boolean;
  allowsProject(project: ProjectScopeTarget): boolean;
  allowsRawPath(candidatePath: string): boolean;
  allowsCwdAndOptionalRelative(cwd: string, relativePath?: string): boolean;
  allowsAgentId(agentId: string): Promise<boolean>;
  allowsAgentIdSync(agentId: string): boolean;
  allowsTerminalId(terminalId: string): boolean;
  allowsScheduleTarget(target: ScheduleScopeTarget): Promise<boolean>;
  allowsScheduleTargetSync(target: ScheduleScopeTarget): boolean;
  allowsLocationSync(target: ScopedLocationTarget): boolean;
}

/** Creates the single shared ownership resolver used by requests, watches, downloads, and delivery. */
export function createSessionScopeResolver(
  deps: Pick<
    SessionScopeResolver,
    | "authorization"
    | "getProject"
    | "getProjectForPath"
    | "getWorkspace"
    | "getWorkspaceForPath"
    | "getAgent"
    | "getAgentSync"
    | "getAgentByHandle"
    | "getTerminal"
    | "getScheduleTarget"
    | "listWorkspaceIdsForProject"
  >,
): SessionScopeResolver {
  const withProjectWorkspaces = (project: ProjectScopeTarget): ProjectScopeTarget => {
    if (!deps.authorization.hasProjectOrWorkspaceConstraint()) return project;
    const hasAllowedWorkspace = deps.listWorkspaceIdsForProject(project.id).some((workspaceId) => {
      const ws = deps.getWorkspace(workspaceId);
      return ws !== undefined && deps.authorization.allowsWorkspace(ws);
    });
    return { ...project, hasAllowedWorkspace };
  };
  const allowsProject = (project: ProjectScopeTarget): boolean =>
    deps.authorization.allowsProject(withProjectWorkspaces(project));
  const allowsProjectId = (projectId: string): boolean => {
    const project = deps.getProject(projectId);
    return project !== undefined && allowsProject(project);
  };
  const allowsWorkspace = (workspace: WorkspaceScopeTarget): boolean =>
    deps.authorization.allowsWorkspace(workspace);
  const allowsWorkspaceId = (workspaceId: string): boolean => {
    const workspace = deps.getWorkspace(workspaceId);
    return workspace !== undefined && allowsWorkspace(workspace);
  };
  const allowsRawPath = (candidatePath: string): boolean => {
    if (!deps.authorization.allowsPath(candidatePath)) return false;
    if (!deps.authorization.hasProjectOrWorkspaceConstraint()) return true;
    const workspace = deps.getWorkspaceForPath(candidatePath);
    if (workspace) return allowsWorkspace(workspace);
    const project = deps.getProjectForPath(candidatePath);
    return project !== undefined && allowsProject(project);
  };
  const allowsCwdAndOptionalRelative = (cwd: string, relativePath?: string): boolean => {
    if (!allowsRawPath(cwd)) return false;
    if (relativePath === undefined || relativePath === "") return true;
    const resolved = nodePath.resolve(cwd, relativePath);
    if (!deps.authorization.allowsPath(resolved)) return false;
    if (!deps.authorization.hasProjectOrWorkspaceConstraint()) return true;
    const ownerWs = deps.getWorkspaceForPath(cwd);
    if (ownerWs && !allowsWorkspace(ownerWs)) return false;
    const targetWs = deps.getWorkspaceForPath(resolved);
    if (targetWs) return allowsWorkspace(targetWs);
    return ownerWs !== undefined
      ? !nodePath.relative(nodePath.resolve(ownerWs.cwd ?? cwd), resolved).startsWith("..")
      : allowsRawPath(resolved);
  };
  const resolveProjectIdForCwd = (cwd: string | undefined): string | null | undefined => {
    if (!cwd) return undefined;
    return deps.getWorkspaceForPath(cwd)?.projectId ?? deps.getProjectForPath(cwd)?.id;
  };
  const allowsLocationSync = (target: ScopedLocationTarget): boolean =>
    deps.authorization.allowsAgent({
      ...target,
      projectId:
        target.projectId ??
        (target.workspaceId ? deps.getWorkspace(target.workspaceId)?.projectId : undefined) ??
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
  const allowsScheduleTarget = async (target: ScheduleScopeTarget): Promise<boolean> =>
    target.type === "agent" ? allowsAgentId(target.agentId) : allowsRawPath(target.cwd);
  const allowsScheduleTargetSync = (target: ScheduleScopeTarget): boolean =>
    target.type === "agent" ? allowsAgentIdSync(target.agentId) : allowsRawPath(target.cwd);
  return {
    ...deps,
    allowsProjectId,
    allowsWorkspaceId,
    allowsWorkspace,
    allowsProject,
    allowsRawPath,
    allowsCwdAndOptionalRelative,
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

async function checkTypedLocation(
  target: {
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
  },
  ctx: SessionScopeResolver,
  requireTarget = false,
): Promise<ScopeCheckResult> {
  const fields: Array<[string | undefined, () => boolean | Promise<boolean>, string]> = [
    [target.projectId, () => ctx.allowsProjectId(target.projectId!), `Project ${target.projectId}`],
    [
      target.workspaceId,
      () => ctx.allowsWorkspaceId(target.workspaceId!),
      `Workspace ${target.workspaceId}`,
    ],
    [
      target.terminalId,
      () => ctx.allowsTerminalId(target.terminalId!),
      `Terminal ${target.terminalId}`,
    ],
    ...[target.agentId, target.parentAgentId, target.callerAgentId].map(
      (id): [string | undefined, () => Promise<boolean>, string] => [
        id,
        () => ctx.allowsAgentId(id!),
        `Agent ${id}`,
      ],
    ),
    ...[target.cwd, target.repoRoot, target.worktreePath].map(
      (p): [string | undefined, () => boolean, string] => [
        p,
        () => ctx.allowsRawPath(p!),
        `Path ${p}`,
      ],
    ),
  ];
  let hasAny = false;
  for (const [value, check, label] of fields) {
    if (!value) continue;
    hasAny = true;
    if (!(await check())) return deny(`${label} is outside session scope`);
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
    const target =
      msg.target.type === "new-agent"
        ? ({ type: "new-agent", cwd: msg.target.config.cwd } as const)
        : ({ type: "agent", agentId: msg.target.agentId } as const);
    return (await ctx.allowsScheduleTarget(target))
      ? ALLOW
      : deny("Schedule target is outside session scope");
  }
  const existing = await ctx.getScheduleTarget(msg.scheduleId);
  if (!existing || !(await ctx.allowsScheduleTarget(existing))) {
    return deny(`Schedule ${msg.scheduleId} is outside session scope`);
  }
  if (msg.type === "schedule/update" && msg.newAgentConfig?.cwd) {
    return ctx.allowsRawPath(msg.newAgentConfig.cwd)
      ? ALLOW
      : deny(`Path ${msg.newAgentConfig.cwd} is outside session scope`);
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
  const existing = msg.handle ? await ctx.getAgentByHandle(msg.handle) : undefined;
  if (existing) {
    return ctx.allowsLocationSync(existing)
      ? ALLOW
      : deny("Agent persistence handle is outside session scope");
  }
  return msg.overrides?.cwd ? ALLOW : deny("Agent persistence handle is outside session scope");
}

type InboundChecker<T extends SessionInboundMessage["type"]> =
  | "unrestricted"
  | "deny_scoped"
  | ((
      msg: InboundOf<T>,
      ctx: SessionScopeResolver,
    ) => ScopeCheckResult | Promise<ScopeCheckResult>);

const loc = (
  msg: {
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
  },
  ctx: SessionScopeResolver,
) => checkTypedLocation(msg, ctx, false);

const fsSingle = (msg: { cwd: string; path?: string }, ctx: SessionScopeResolver) =>
  ctx.allowsCwdAndOptionalRelative(msg.cwd, msg.path)
    ? ALLOW
    : deny("Filesystem path is outside session scope");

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
  create_agent_request: (msg, ctx) =>
    checkTypedLocation(
      { workspaceId: msg.workspaceId, cwd: msg.config.cwd, callerAgentId: msg.callerAgentId },
      ctx,
      true,
    ),
  "agent.create.request": (msg, ctx) =>
    checkTypedLocation(
      { workspaceId: msg.workspaceId, cwd: msg.config.cwd, callerAgentId: msg.callerAgentId },
      ctx,
      true,
    ),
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
  "daemon.update.request": "unrestricted",
  delete_agent_request: loc,
  "diagnostics.request": "unrestricted",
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
  "file.upload.request": "deny_scoped",
  file_download_token_request: fsSingle,
  file_explorer_request: fsSingle,
  "forge.search.request": loc,
  "fs.entry.create.request": (msg, ctx) => {
    const rel = msg.parentPath ? nodePath.join(msg.parentPath, msg.name) : msg.name;
    return fsSingle({ cwd: msg.cwd, path: rel }, ctx);
  },
  "fs.entry.delete.request": fsSingle,
  "fs.entry.duplicate.request": fsSingle,
  "fs.entry.rename.request": checkFsRename,
  "fs.file.subscribe.request": fsSingle,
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
  import_agent_request: loc,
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
  "project.remove.request": loc,
  "project.rename.request": loc,
  project_icon_request: loc,
  "provider.installation.inspect.request": "unrestricted",
  "provider.installation.check_updates.request": "unrestricted",
  "provider.installation.update.request": "unrestricted",
  "provider.installation.update.subscribe.request": "unrestricted",
  "provider.instance.secrets.set.request": "unrestricted",
  "provider.usage.list.request": "unrestricted",
  "usage.list_reports.request": "unrestricted",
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

/** Checks an inbound message against its schema-typed policy in {@link INBOUND_SCOPE_CHECKERS}. */
export async function checkInboundScope(
  msg: SessionInboundMessage,
  ctx: SessionScopeResolver,
): Promise<ScopeCheckResult> {
  if (!ctx.authorization.hasScope()) return ALLOW;
  const checker = INBOUND_SCOPE_CHECKERS[msg.type] as
    | "unrestricted"
    | "deny_scoped"
    | ((
        m: SessionInboundMessage,
        c: SessionScopeResolver,
      ) => ScopeCheckResult | Promise<ScopeCheckResult>);
  if (typeof checker === "string") {
    return checker === "unrestricted"
      ? ALLOW
      : deny("Operation is not allowed under a scoped session");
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

const OUTBOUND_FILTERS: {
  [T in SessionOutboundMessage["type"]]?: OutboundFilter<T>;
} = {
  "project.list.response": (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      projects: msg.payload.projects.filter((project) =>
        ctx.allowsProject({ id: project.projectId, path: project.projectRootPath }),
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
  "creation.subscribe.response": (msg, ctx) =>
    msg.payload.snapshot === null || allowsCreationSnapshot(msg.payload.snapshot, ctx)
      ? msg
      : { ...msg, payload: { ...msg.payload, snapshot: null } },
  "workspace.create.update": (msg, ctx) => (allowsCreationSnapshot(msg.payload, ctx) ? msg : null),
  "agent.create.update": (msg, ctx) => (allowsCreationSnapshot(msg.payload, ctx) ? msg : null),
  workspace_setup_progress: (msg, ctx) =>
    ctx.allowsWorkspaceId(msg.payload.workspaceId) ? msg : null,
  script_status_update: (msg, ctx) => (ctx.allowsWorkspaceId(msg.payload.workspaceId) ? msg : null),
  "workspace.archive.list.response": (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      workspaces: msg.payload.workspaces.filter((ws) =>
        ctx.allowsWorkspace({
          id: ws.workspaceId,
          projectId: ws.projectId,
          cwd: ctx.getWorkspace(ws.workspaceId)?.cwd,
        }),
      ),
    },
  }),
  "schedule/list/response": (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      schedules: msg.payload.schedules.filter((schedule) =>
        schedule.target.type === "agent"
          ? ctx.allowsAgentIdSync(schedule.target.agentId)
          : ctx.allowsRawPath(schedule.target.config.cwd),
      ),
    },
  }),
  fetch_agents_response: (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      entries: msg.payload.entries.filter((entry) =>
        ctx.allowsLocationSync({ workspaceId: entry.agent.workspaceId, cwd: entry.agent.cwd }),
      ),
    },
  }),
  fetch_agent_history_response: (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      entries: msg.payload.entries.filter((entry) =>
        ctx.allowsLocationSync({ workspaceId: entry.agent.workspaceId, cwd: entry.agent.cwd }),
      ),
    },
  }),
  fetch_recent_provider_sessions_response: (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      entries: msg.payload.entries.filter((entry) => ctx.allowsRawPath(entry.cwd)),
    },
  }),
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
  agent_status: (msg, ctx) =>
    ctx.allowsLocationSync({ workspaceId: msg.payload.info.workspaceId, cwd: msg.payload.info.cwd })
      ? msg
      : null,
  "agent.provider_subagents.update": (msg, ctx) => {
    const parentAgentId =
      msg.payload.kind === "upsert"
        ? msg.payload.subagent.parentAgentId
        : msg.payload.parentAgentId;
    return ctx.allowsAgentIdSync(parentAgentId) ? msg : null;
  },
  agent_stream: filterByAgentId,
  agent_attention_required: filterByAgentId,
  agent_permission_request: filterByAgentId,
  agent_permission_resolved: filterByAgentId,
  agent_archived: filterByAgentId,
  agent_deleted: filterByAgentId,
  "agent.timeline.replacement": filterByAgentId,
  "agent.timeline.rewind": filterByAgentId,
  "agent.background_work.update": filterByAgentId,
  list_terminals_response: (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      terminals: msg.payload.terminals.filter((terminal) => {
        const resolved = ctx.getTerminal(terminal.id);
        return ctx.allowsLocationSync({
          workspaceId: resolved?.workspaceId,
          cwd: resolved?.cwd ?? terminal.cwd,
        });
      }),
    },
  }),
  terminals_changed: (msg, ctx) => {
    const workspaceId = msg.payload.workspaceId;
    if (workspaceId && !ctx.allowsWorkspaceId(workspaceId)) return null;
    return {
      ...msg,
      payload: {
        ...msg.payload,
        terminals: msg.payload.terminals.filter((terminal) => {
          const resolved = ctx.getTerminal(terminal.id);
          return ctx.allowsLocationSync({
            workspaceId: resolved?.workspaceId ?? workspaceId,
            cwd: resolved?.cwd ?? terminal.cwd,
          });
        }),
      },
    };
  },
  terminal_stream_exit: (msg, ctx) => (ctx.allowsTerminalId(msg.payload.terminalId) ? msg : null),
  terminal_attention_required: (msg, ctx) =>
    ctx.allowsLocationSync({ workspaceId: msg.payload.workspaceId, cwd: msg.payload.cwd })
      ? msg
      : null,
  checkout_status_update: (msg, ctx) => (ctx.allowsRawPath(msg.payload.cwd) ? msg : null),
  checkout_diff_update: (msg, ctx) => (ctx.allowsRawPath(msg.payload.cwd) ? msg : null),
  "fs.file.update": (msg, ctx) =>
    ctx.allowsCwdAndOptionalRelative(msg.payload.version.cwd, msg.payload.version.path)
      ? msg
      : null,
  "project.suggestions.response": (msg, ctx) => ({
    ...msg,
    payload: {
      ...msg.payload,
      suggestions: msg.payload.suggestions.filter((suggestion) =>
        ctx.allowsRawPath(suggestion.rootPath),
      ),
    },
  }),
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
    | ((m: SessionOutboundMessage, c: SessionScopeResolver) => SessionOutboundMessage | null)
    | undefined;
  return handler ? handler(msg, ctx) : msg;
}
