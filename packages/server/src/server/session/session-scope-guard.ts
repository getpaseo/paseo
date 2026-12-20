import nodePath from "node:path";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import type {
  ProjectScopeTarget,
  ScopedLocationTarget,
  SessionAuthorization,
  WorkspaceScopeTarget,
} from "../authorization/index.js";

/** Narrow lookup surface supplied by `Session` so all scope checks share one ownership rule. */
export interface SessionScopeResolver {
  readonly authorization: SessionAuthorization;
  getProject(projectId: string): ProjectScopeTarget | undefined;
  getProjectForPath(candidatePath: string): ProjectScopeTarget | undefined;
  getWorkspace(workspaceId: string): WorkspaceScopeTarget | undefined;
  getWorkspaceForPath(candidatePath: string): WorkspaceScopeTarget | undefined;
  getAgent(agentId: string): Promise<ScopedLocationTarget | undefined>;
  getAgentSync(agentId: string): ScopedLocationTarget | undefined;
  getTerminal(terminalId: string): ScopedLocationTarget | undefined;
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
    | "getTerminal"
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
    allowsLocationSync,
  };
}

export type ScopeCheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

const ALLOW: ScopeCheckResult = { allowed: true };

function deny(reason: string): ScopeCheckResult {
  return { allowed: false, reason };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asIdArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [value];
}

async function checkAllIds(
  ids: readonly unknown[],
  allow: (id: string) => boolean | Promise<boolean>,
  label: string,
): Promise<ScopeCheckResult> {
  for (const id of ids) {
    if (typeof id === "string" && !(await allow(id))) {
      return deny(`${label} ${id} is outside session scope`);
    }
  }
  return ALLOW;
}

/** Explicit scope enforcement policy required for every inbound session RPC. */
export type InboundScopePolicy =
  | "unrestricted"
  | "deny_scoped"
  | "collection"
  | "location"
  | "sync_args"
  | "workspace_create"
  | "project_create_dir"
  | "project_clone"
  | "fs_create"
  | "fs_rename"
  | "fs_single"
  | "agent_create"
  | "terminal_create"
  | "timeline_subscribe"
  | "close_items"
  | "workspace_batch"
  | "agent_batch";

/** Compile-time exhaustive policy map matching `operation-permissions.ts`. */
export const INBOUND_SCOPE_POLICY = {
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
  abort_request: "location",
  "agent.config.apply.request": "location",
  "agent.detach.request": "location",
  "agent.fork_context.request": "location",
  "agent.provider_subagents.list.request": "location",
  "agent.provider_subagents.archive.request": "location",
  "agent.background_work.list.request": "location",
  "agent.background_work.stop.request": "location",
  "agent.queue.sync.request": "sync_args",
  "agent.archive.sync.request": "sync_args",
  "agent.queue.withdraw.request": "location",
  "agent.queue.promote.request": "location",
  "agent.provider_subagents.timeline.get.request": "location",
  "agent.provider.switch.request": "location",
  "agent.rewind.request": "location",
  "agent.skills.get_status.request": "unrestricted",
  "agent.skills.import_legacy_selection.request": "unrestricted",
  "agent.skills.reconcile.request": "unrestricted",
  "agent.skills.save_selection.request": "unrestricted",
  "agent.skills.uninstall.request": "unrestricted",
  "agent.timeline.search.request": "location",
  "agent.timeline.list_prompts.request": "location",
  "agent.timeline.append.request": "location",
  "browser.host.register.request": "unrestricted",
  "subscription.release.request": "unrestricted",
  "session.events.set_subscription.request": "unrestricted",
  "agent.timeline.set_subscription.request": "timeline_subscribe",
  agent_permission_response: "location",
  "agent.unarchive.request": "location",
  archive_agent_request: "location",
  archive_workspace_request: "location",
  audio_played: "unrestricted",
  branch_suggestions_request: "location",
  "browser.automation.execute.response": "unrestricted",
  cancel_agent_request: "location",
  capture_terminal_request: "location",
  "chat/create": "unrestricted",
  "chat/delete": "unrestricted",
  "chat/inspect": "unrestricted",
  "chat/list": "unrestricted",
  "chat/post": "unrestricted",
  "chat/read": "unrestricted",
  "chat/wait": "unrestricted",
  "checkout.commits.file_diff.request": "location",
  "checkout.commits.list.request": "location",
  "checkout.worktrees.list.request": "location",
  "checkout.discard_changes.request": "location",
  "checkout.forge.get_check_details.request": "location",
  "checkout.forge.set_auto_merge.request": "location",
  "checkout.github.get_check_details.request": "location",
  "checkout.github.set_auto_merge.request": "location",
  "checkout.refresh.request": "location",
  "checkout.rename_branch.request": "location",
  checkout_commit_request: "location",
  checkout_merge_from_base_request: "location",
  checkout_merge_request: "location",
  checkout_pr_create_request: "location",
  checkout_pr_merge_request: "location",
  checkout_pr_status_request: "location",
  checkout_pull_request: "location",
  checkout_push_request: "location",
  checkout_status_request: "location",
  checkout_switch_branch_request: "location",
  clear_agent_attention: "agent_batch",
  client_heartbeat: "unrestricted",
  close_items_request: "close_items",
  create_agent_request: "agent_create",
  "agent.create.request": "agent_create",
  "creation.subscribe.request": "unrestricted",
  create_paseo_worktree_request: "location",
  create_terminal_request: "terminal_create",
  "daemon.auth.password.set.request": "unrestricted",
  "daemon.clients.list.request": "unrestricted",
  "daemon.config.reload.request": "unrestricted",
  "daemon.get_pairing_offer.request": "unrestricted",
  "daemon.get_status.request": "unrestricted",
  "daemon.tailscale.set.request": "unrestricted",
  "daemon.update.request": "unrestricted",
  delete_agent_request: "location",
  "diagnostics.request": "unrestricted",
  dictation_stream_cancel: "unrestricted",
  dictation_stream_chunk: "unrestricted",
  dictation_stream_finish: "unrestricted",
  dictation_stream_start: "unrestricted",
  directory_suggestions_request: "collection",
  fetch_agent_history_request: "collection",
  fetch_agent_request: "location",
  fetch_agent_timeline_request: "location",
  fetch_agents_request: "collection",
  fetch_recent_provider_sessions_request: "collection",
  fetch_workspace_request: "location",
  fetch_workspaces_request: "collection",
  "file.upload.request": "deny_scoped",
  file_download_token_request: "fs_single",
  file_explorer_request: "fs_single",
  "forge.search.request": "location",
  "fs.entry.create.request": "fs_create",
  "fs.entry.delete.request": "fs_single",
  "fs.entry.duplicate.request": "fs_single",
  "fs.entry.rename.request": "fs_rename",
  "fs.file.subscribe.request": "fs_single",
  "fs.file.unsubscribe.request": "unrestricted",
  "fs.file.write.request": "fs_single",
  get_daemon_config_request: "unrestricted",
  get_providers_snapshot_request: "unrestricted",
  github_search_request: "location",
  "hub.execution.agent.create.request": "unrestricted",
  "hub.execution.agent.validate.request": "unrestricted",
  "hub.execution.control.request": "unrestricted",
  "hub.management.daemon.connect.request": "unrestricted",
  "hub.management.daemon.disconnect.request": "unrestricted",
  "hub.management.daemon.get_status.request": "unrestricted",
  "hub.management.daemon.permissions.update.request": "unrestricted",
  import_agent_request: "location",
  kill_terminal_request: "location",
  list_available_editors_request: "unrestricted",
  list_available_providers_request: "unrestricted",
  list_commands_request: "unrestricted",
  list_provider_features_request: "unrestricted",
  "provider.controls.list.request": "unrestricted",
  list_provider_models_request: "unrestricted",
  list_provider_modes_request: "unrestricted",
  list_terminals_request: "collection",
  "loop/inspect": "unrestricted",
  "loop/list": "unrestricted",
  "loop/logs": "unrestricted",
  "loop/run": "unrestricted",
  "loop/stop": "unrestricted",
  "network.tunnel.create_ticket.request": "unrestricted",
  open_in_editor_request: "location",
  open_project_request: "location",
  paseo_worktree_archive_request: "location",
  paseo_worktree_list_request: "collection",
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
  "project.add.request": "location",
  "project.create_directory.request": "project_create_dir",
  "project.github.clone.request": "project_clone",
  "project.icon.get.request": "location",
  "project.icon.set.request": "location",
  "project.list.request": "collection",
  "project.suggestions.request": "collection",
  "project.remove.request": "location",
  "project.rename.request": "location",
  project_icon_request: "location",
  "provider.installation.inspect.request": "unrestricted",
  "provider.installation.check_updates.request": "unrestricted",
  "provider.installation.update.request": "unrestricted",
  "provider.installation.update.subscribe.request": "unrestricted",
  "provider.instance.secrets.set.request": "unrestricted",
  "provider.usage.list.request": "unrestricted",
  "usage.list_reports.request": "unrestricted",
  provider_diagnostic_request: "unrestricted",
  pull_request_timeline_request: "location",
  "push.unregister.request": "unrestricted",
  read_project_config_request: "location",
  refresh_agent_request: "location",
  refresh_providers_snapshot_request: "unrestricted",
  register_push_token: "unrestricted",
  restart_server_request: "unrestricted",
  resume_agent_request: "location",
  "schedule/create": "unrestricted",
  "schedule/delete": "unrestricted",
  "schedule/inspect": "unrestricted",
  "schedule/list": "unrestricted",
  "schedule/logs": "unrestricted",
  "schedule/pause": "unrestricted",
  "schedule/resume": "unrestricted",
  "schedule/run-once": "unrestricted",
  "schedule/update": "unrestricted",
  send_agent_message_request: "location",
  set_agent_feature_request: "location",
  set_agent_mode_request: "location",
  set_agent_model_request: "location",
  set_agent_thinking_request: "location",
  set_daemon_config_request: "unrestricted",
  "speech.local_models.list.request": "unrestricted",
  "speech.local_models.download.request": "unrestricted",
  "speech.local_models.delete.request": "unrestricted",
  set_voice_mode: "location",
  shutdown_server_request: "unrestricted",
  start_workspace_script_request: "location",
  stash_list_request: "location",
  stash_pop_request: "location",
  stash_save_request: "location",
  "checkout.diff.get.request": "location",
  "diff.subscribe.request": "location",
  "diff.unsubscribe.request": "unrestricted",
  subscribe_checkout_diff_request: "location",
  subscribe_terminal_request: "location",
  subscribe_terminals_request: "collection",
  "terminal.rename.request": "location",
  terminal_input: "location",
  unsubscribe_checkout_diff_request: "unrestricted",
  unsubscribe_terminal_request: "unrestricted",
  unsubscribe_terminals_request: "collection",
  update_agent_request: "location",
  validate_branch_request: "location",
  voice_audio_chunk: "location",
  wait_for_finish_request: "location",
  "workspace.clear_attention.request": "workspace_batch",
  "workspace.mark_unread.request": "location",
  "workspace.create.request": "workspace_create",
  "workspace.github.search_repositories.request": "unrestricted",
  "workspace.label.assignment.set.request": "location",
  "workspace.label.delete.inspect.request": "unrestricted",
  "workspace.label.delete.request": "unrestricted",
  "workspace.label.list.request": "collection",
  "workspace.label.update.request": "unrestricted",
  "agent.metadata.update.request": "location",
  "workspace.metadata.update.request": "location",
  "workspace.pin.set.request": "location",
  "workspace.base_branch.set.request": "location",
  "workspace.recovery.inspect.request": "location",
  "workspace.archive.inspect.request": "location",
  "workspace.archive.list.request": "collection",
  "workspace.archive.sync.request": "collection",
  "workspace.recovery.restore.request": "location",
  "workspace.archive.undo.request": "location",
  "workspace.script.list.request": "location",
  "workspace.script.start.request": "location",
  "workspace.script.stop.request": "location",
  "workspace.script.tunnel.open.request": "location",
  "workspace.script.tunnel.close.request": "location",
  "workspace.title.set.request": "location",
  workspace_setup_status_request: "location",
  "workspace.setup.subscribe.request": "location",
  "workspace.setup.run.request": "location",
  write_project_config_request: "location",
} as const satisfies Record<SessionInboundMessage["type"], InboundScopePolicy>;

function checkWorkspaceCreateScope(
  record: Record<string, unknown>,
  ctx: SessionScopeResolver,
): ScopeCheckResult {
  const source = isObjectRecord(record.source) ? record.source : undefined;
  if (!source) return deny("workspace.create.request target is outside session scope");
  const kind = stringField(source, "kind");
  if (kind === "managed_directory") {
    return deny("Managed directory workspace creation is not allowed under a scoped session");
  }
  const projectId = stringField(source, "projectId");
  const targetPath = stringField(source, kind === "directory" ? "path" : "cwd");
  if (projectId && !ctx.allowsProjectId(projectId)) {
    return deny(`Project ${projectId} is outside session scope`);
  }
  if (targetPath && !ctx.allowsRawPath(targetPath)) {
    return deny(`Path ${targetPath} is outside session scope`);
  }
  return projectId || targetPath
    ? ALLOW
    : deny("workspace.create.request target is outside session scope");
}

function checkFsRenameScope(
  record: Record<string, unknown>,
  ctx: SessionScopeResolver,
): ScopeCheckResult {
  const cwd = stringField(record, "cwd");
  const relPath = stringField(record, "path");
  const name = stringField(record, "name");
  if (!cwd || !relPath || !name) return deny("Filesystem path is outside session scope");
  const parentDir = nodePath.posix.dirname(relPath);
  const nextRel = parentDir === "." ? name : nodePath.posix.join(parentDir, name);
  return ctx.allowsCwdAndOptionalRelative(cwd, relPath) &&
    ctx.allowsCwdAndOptionalRelative(cwd, nextRel)
    ? ALLOW
    : deny("Filesystem path is outside session scope");
}

function checkFsCreateScope(
  record: Record<string, unknown>,
  ctx: SessionScopeResolver,
): ScopeCheckResult {
  const cwd = stringField(record, "cwd");
  const parentPath = typeof record.parentPath === "string" ? record.parentPath : "";
  const name = typeof record.name === "string" ? record.name : "";
  const rel = parentPath ? nodePath.join(parentPath, name) : name;
  return cwd && ctx.allowsCwdAndOptionalRelative(cwd, rel)
    ? ALLOW
    : deny("Filesystem path is outside session scope");
}

function checkLocationPathFields(
  record: Record<string, unknown>,
  ctx: SessionScopeResolver,
): { result: ScopeCheckResult; hasPath: boolean } {
  let hasPath = false;
  for (const field of ["repoRoot", "cwd"] as const) {
    const value = stringField(record, field);
    if (!value) continue;
    hasPath = true;
    if (!ctx.allowsRawPath(value)) {
      return { result: deny(`Path ${value} is outside session scope`), hasPath };
    }
  }
  const filePath = stringField(record, "filePath");
  if (filePath && nodePath.isAbsolute(filePath) && !ctx.allowsRawPath(filePath)) {
    return { result: deny(`Path ${filePath} is outside session scope`), hasPath };
  }
  return { result: ALLOW, hasPath };
}

async function checkLocationFields(
  record: Record<string, unknown>,
  ctx: SessionScopeResolver,
  requireTarget: boolean,
): Promise<ScopeCheckResult> {
  const projectId = stringField(record, "projectId");
  if (projectId && !ctx.allowsProjectId(projectId)) {
    return deny(`Project ${projectId} is outside session scope`);
  }
  const workspaceId = stringField(record, "workspaceId");
  if (workspaceId && !ctx.allowsWorkspaceId(workspaceId)) {
    return deny(`Workspace ${workspaceId} is outside session scope`);
  }
  const agentId = stringField(record, "agentId");
  if (agentId && !(await ctx.allowsAgentId(agentId))) {
    return deny(`Agent ${agentId} is outside session scope`);
  }
  const terminalId = stringField(record, "terminalId");
  if (terminalId && !ctx.allowsTerminalId(terminalId)) {
    return deny(`Terminal ${terminalId} is outside session scope`);
  }
  const paths = checkLocationPathFields(record, ctx);
  if (!paths.result.allowed) return paths.result;
  const hasAny = Boolean(projectId || workspaceId || agentId || terminalId || paths.hasPath);
  return requireTarget && !hasAny ? deny("Target is outside session scope") : ALLOW;
}

const INBOUND_POLICY_HANDLERS: Record<
  Exclude<InboundScopePolicy, "unrestricted">,
  (
    record: Record<string, unknown>,
    ctx: SessionScopeResolver,
  ) => ScopeCheckResult | Promise<ScopeCheckResult>
> = {
  deny_scoped: () => deny("Operation is not allowed under a scoped session"),
  collection: (record, ctx) => checkLocationFields(record, ctx, false),
  location: (record, ctx) => checkLocationFields(record, ctx, false),
  sync_args: (record, ctx) =>
    isObjectRecord(record.args)
      ? checkLocationFields(record.args, ctx, true)
      : deny("Sync target is outside session scope"),
  workspace_create: checkWorkspaceCreateScope,
  project_create_dir: (record, ctx) => {
    const parentPath = stringField(record, "parentPath");
    const name = stringField(record, "name");
    return parentPath && name && ctx.allowsCwdAndOptionalRelative(parentPath, name)
      ? ALLOW
      : deny("Target directory is outside session scope");
  },
  project_clone: (record, ctx) => {
    const targetDirectory = stringField(record, "targetDirectory");
    return targetDirectory && ctx.allowsRawPath(targetDirectory)
      ? ALLOW
      : deny("Clone target directory is outside session scope");
  },
  fs_create: checkFsCreateScope,
  fs_rename: checkFsRenameScope,
  fs_single: (record, ctx) => {
    const cwd = stringField(record, "cwd");
    const relPath = typeof record.path === "string" ? record.path : undefined;
    return cwd && ctx.allowsCwdAndOptionalRelative(cwd, relPath)
      ? ALLOW
      : deny("Filesystem path is outside session scope");
  },
  agent_create: (record, ctx) => {
    const config = isObjectRecord(record.config) ? record.config : undefined;
    const merged = config ? { ...record, cwd: stringField(config, "cwd") } : record;
    return checkLocationFields(merged, ctx, true);
  },
  terminal_create: (record, ctx) => checkLocationFields(record, ctx, true),
  timeline_subscribe: (record, ctx) =>
    checkAllIds(asIdArray(record.agentIds), (id) => ctx.allowsAgentId(id), "Agent"),
  close_items: async (record, ctx) => {
    const wsCheck = await checkAllIds(
      Array.isArray(record.workspaceIds) ? record.workspaceIds : [],
      (id) => ctx.allowsWorkspaceId(id),
      "Workspace",
    );
    if (!wsCheck.allowed) return wsCheck;
    return checkAllIds(
      Array.isArray(record.agentIds) ? record.agentIds : [],
      (id) => ctx.allowsAgentId(id),
      "Agent",
    );
  },
  workspace_batch: (record, ctx) =>
    checkAllIds(asIdArray(record.workspaceId), (id) => ctx.allowsWorkspaceId(id), "Workspace"),
  agent_batch: (record, ctx) =>
    checkAllIds(asIdArray(record.agentId), (id) => ctx.allowsAgentId(id), "Agent"),
};

/** Checks an inbound message against its explicit policy in {@link INBOUND_SCOPE_POLICY}. */
export async function checkInboundScope(
  msg: SessionInboundMessage,
  ctx: SessionScopeResolver,
): Promise<ScopeCheckResult> {
  if (!ctx.authorization.hasScope()) return ALLOW;
  const policy = INBOUND_SCOPE_POLICY[msg.type];
  if (policy === "unrestricted") return ALLOW;
  return INBOUND_POLICY_HANDLERS[policy](msg as unknown as Record<string, unknown>, ctx);
}

type OutboundFilter = (
  msg: SessionOutboundMessage,
  ctx: SessionScopeResolver,
) => SessionOutboundMessage | null;

const OUTBOUND_FILTERS: Partial<Record<SessionOutboundMessage["type"], OutboundFilter>> = {
  "project.list.response": (msg, ctx) => {
    if (msg.type !== "project.list.response") return msg;
    const projects = msg.payload.projects.filter((project) =>
      ctx.allowsProject({ id: project.projectId, path: project.projectRootPath }),
    );
    return { ...msg, payload: { ...msg.payload, projects } };
  },
  "project.update": (msg, ctx) => {
    if (msg.type !== "project.update") return msg;
    if (msg.payload.kind === "upsert") {
      return ctx.allowsProject({
        id: msg.payload.project.projectId,
        path: msg.payload.project.projectRootPath,
      })
        ? msg
        : null;
    }
    return ctx.allowsProjectId(msg.payload.projectId) ? msg : null;
  },
  fetch_workspaces_response: (msg, ctx) => {
    if (msg.type !== "fetch_workspaces_response") return msg;
    const entries = msg.payload.entries.filter((workspace) =>
      ctx.allowsWorkspace({
        id: workspace.id,
        projectId: workspace.projectId,
        cwd: workspace.workspaceDirectory,
      }),
    );
    const emptyProjects = msg.payload.emptyProjects.filter((project) =>
      ctx.allowsProject({ id: project.projectId, path: project.projectRootPath }),
    );
    return { ...msg, payload: { ...msg.payload, entries, emptyProjects } };
  },
  workspace_update: (msg, ctx) => {
    if (msg.type !== "workspace_update") return msg;
    if (msg.payload.kind === "upsert") {
      return ctx.allowsWorkspace({
        id: msg.payload.workspace.id,
        projectId: msg.payload.workspace.projectId,
        cwd: msg.payload.workspace.workspaceDirectory,
      })
        ? msg
        : null;
    }
    return ctx.allowsWorkspaceId(msg.payload.id) ? msg : null;
  },
  "workspace.create.update": (msg, ctx) => {
    const wsId = (msg as { payload?: { workspaceId?: string } }).payload?.workspaceId;
    return wsId !== undefined && ctx.allowsWorkspaceId(wsId) ? msg : null;
  },
  workspace_setup_progress: (msg, ctx) =>
    msg.type === "workspace_setup_progress" && ctx.allowsWorkspaceId(msg.payload.workspaceId)
      ? msg
      : null,
  script_status_update: (msg, ctx) =>
    msg.type === "script_status_update" && ctx.allowsWorkspaceId(msg.payload.workspaceId)
      ? msg
      : null,
  "workspace.archive.list.response": (msg, ctx) => {
    if (msg.type !== "workspace.archive.list.response") return msg;
    const workspaces = msg.payload.workspaces.filter((ws) =>
      ctx.allowsWorkspace({
        id: ws.workspaceId,
        projectId: ws.projectId,
        cwd: ctx.getWorkspace(ws.workspaceId)?.cwd,
      }),
    );
    return { ...msg, payload: { ...msg.payload, workspaces } };
  },
  fetch_agents_response: (msg, ctx) => {
    if (msg.type !== "fetch_agents_response") return msg;
    const entries = msg.payload.entries.filter((entry) =>
      ctx.allowsLocationSync({ workspaceId: entry.agent.workspaceId, cwd: entry.agent.cwd }),
    );
    return { ...msg, payload: { ...msg.payload, entries } };
  },
  fetch_agent_history_response: (msg, ctx) => {
    if (msg.type !== "fetch_agent_history_response") return msg;
    const entries = msg.payload.entries.filter((entry) =>
      ctx.allowsLocationSync({ workspaceId: entry.agent.workspaceId, cwd: entry.agent.cwd }),
    );
    return { ...msg, payload: { ...msg.payload, entries } };
  },
  fetch_recent_provider_sessions_response: (msg, ctx) => {
    if (msg.type !== "fetch_recent_provider_sessions_response") return msg;
    const entries = msg.payload.entries.filter((entry) => ctx.allowsRawPath(entry.cwd));
    return { ...msg, payload: { ...msg.payload, entries } };
  },
  agent_update: (msg, ctx) => {
    if (msg.type !== "agent_update") return msg;
    if (msg.payload.kind === "upsert") {
      return ctx.allowsLocationSync({
        workspaceId: msg.payload.agent.workspaceId,
        cwd: msg.payload.agent.cwd,
      })
        ? msg
        : null;
    }
    return ctx.allowsAgentIdSync(msg.payload.agentId) ? msg : null;
  },
  agent_status: (msg, ctx) =>
    msg.type === "agent_status" &&
    ctx.allowsLocationSync({ workspaceId: msg.payload.info.workspaceId, cwd: msg.payload.info.cwd })
      ? msg
      : null,
  "agent.provider_subagents.update": (msg, ctx) => {
    if (msg.type !== "agent.provider_subagents.update") return msg;
    const parentAgentId =
      msg.payload.kind === "upsert"
        ? msg.payload.subagent.parentAgentId
        : msg.payload.parentAgentId;
    return ctx.allowsAgentIdSync(parentAgentId) ? msg : null;
  },
  "agent.create.update": (msg, ctx) => {
    const payload = (msg as { payload?: { workspaceId?: string; agentId?: string } }).payload;
    if (payload?.workspaceId) return ctx.allowsWorkspaceId(payload.workspaceId) ? msg : null;
    return payload?.agentId !== undefined && ctx.allowsAgentIdSync(payload.agentId) ? msg : null;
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
  list_terminals_response: (msg, ctx) => {
    if (msg.type !== "list_terminals_response") return msg;
    const terminals = msg.payload.terminals.filter((terminal) => {
      const resolved = ctx.getTerminal(terminal.id);
      return ctx.allowsLocationSync({
        workspaceId: resolved?.workspaceId,
        cwd: resolved?.cwd ?? terminal.cwd,
      });
    });
    return { ...msg, payload: { ...msg.payload, terminals } };
  },
  terminals_changed: (msg, ctx) => {
    if (msg.type !== "terminals_changed") return msg;
    const workspaceId = msg.payload.workspaceId;
    if (workspaceId && !ctx.allowsWorkspaceId(workspaceId)) return null;
    const terminals = msg.payload.terminals.filter((terminal) => {
      const resolved = ctx.getTerminal(terminal.id);
      return ctx.allowsLocationSync({
        workspaceId: resolved?.workspaceId ?? workspaceId,
        cwd: resolved?.cwd ?? terminal.cwd,
      });
    });
    return { ...msg, payload: { ...msg.payload, terminals } };
  },
  terminal_stream_exit: (msg, ctx) =>
    msg.type === "terminal_stream_exit" && ctx.allowsTerminalId(msg.payload.terminalId)
      ? msg
      : null,
  terminal_attention_required: (msg, ctx) =>
    msg.type === "terminal_attention_required" &&
    ctx.allowsLocationSync({ workspaceId: msg.payload.workspaceId, cwd: msg.payload.cwd })
      ? msg
      : null,
  checkout_status_update: (msg, ctx) =>
    msg.type === "checkout_status_update" && ctx.allowsRawPath(msg.payload.cwd) ? msg : null,
  checkout_diff_update: (msg, ctx) =>
    msg.type === "checkout_diff_update" && ctx.allowsRawPath(msg.payload.cwd) ? msg : null,
  "fs.file.update": (msg, ctx) =>
    msg.type === "fs.file.update" &&
    ctx.allowsCwdAndOptionalRelative(msg.payload.version.cwd, msg.payload.version.path)
      ? msg
      : null,
  directory_suggestions_response: (msg, ctx) => {
    if (msg.type !== "directory_suggestions_response") return msg;
    const entries = msg.payload.entries.filter((entry) => ctx.allowsRawPath(entry.path));
    return { ...msg, payload: { ...msg.payload, entries } };
  },
  "project.suggestions.response": (msg, ctx) => {
    if (msg.type !== "project.suggestions.response") return msg;
    const suggestions = msg.payload.suggestions.filter((suggestion) =>
      ctx.allowsRawPath(suggestion.rootPath),
    );
    return { ...msg, payload: { ...msg.payload, suggestions } };
  },
};

function filterByAgentId(
  msg: SessionOutboundMessage,
  ctx: SessionScopeResolver,
): SessionOutboundMessage | null {
  const agentId = (msg as { payload?: { agentId?: string } }).payload?.agentId;
  return agentId !== undefined && ctx.allowsAgentIdSync(agentId) ? msg : null;
}

/**
 * Projects or drops an outbound message in one place before delivery.
 * Collection sync streams (`agent.queue`, `agent.archive`, `workspace.archive`) project per-item
 * inside `handleSyncRequest` and revoke via `allow()` on scope narrowing.
 */
export function filterOutboundScope(
  msg: SessionOutboundMessage,
  ctx: SessionScopeResolver,
): SessionOutboundMessage | null {
  if (!ctx.authorization.hasScope()) return msg;
  const handler = OUTBOUND_FILTERS[msg.type];
  return handler ? handler(msg, ctx) : msg;
}
