import nodePath from "node:path";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import type {
  ProjectScopeTarget,
  ScopedLocationTarget,
  SessionAuthorization,
  WorkspaceScopeTarget,
} from "../authorization/index.js";

/** Narrow lookup surface supplied by `Session` so scope checks stay pure and synchronous. */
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
  getScheduleAgentLocation?(scheduleId: string): Promise<ScopedLocationTarget | undefined>;
}

export type ScopeCheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

const ALLOW: ScopeCheckResult = { allowed: true };

function deny(reason: string): ScopeCheckResult {
  return { allowed: false, reason };
}

function projectTargetWithWorkspaces(
  ctx: SessionScopeResolver,
  project: ProjectScopeTarget,
): ProjectScopeTarget {
  if (!ctx.authorization.hasProjectOrWorkspaceConstraint()) return project;
  const hasAllowedWorkspace = ctx.listWorkspaceIdsForProject(project.id).some((workspaceId) => {
    const ws = ctx.getWorkspace(workspaceId);
    return ws !== undefined && ctx.authorization.allowsWorkspace(ws);
  });
  return { ...project, hasAllowedWorkspace };
}

function allowsProjectId(ctx: SessionScopeResolver, projectId: string): boolean {
  const project = ctx.getProject(projectId);
  if (!project) return false;
  return ctx.authorization.allowsProject(projectTargetWithWorkspaces(ctx, project));
}

function allowsWorkspaceId(ctx: SessionScopeResolver, workspaceId: string): boolean {
  const workspace = ctx.getWorkspace(workspaceId);
  if (!workspace) return false;
  return ctx.authorization.allowsWorkspace(workspace);
}

function allowsRawPath(ctx: SessionScopeResolver, candidatePath: string): boolean {
  if (!ctx.authorization.allowsPath(candidatePath)) return false;
  if (!ctx.authorization.hasProjectOrWorkspaceConstraint()) return true;
  const workspace = ctx.getWorkspaceForPath(candidatePath);
  if (workspace) return ctx.authorization.allowsWorkspace(workspace);
  const project = ctx.getProjectForPath(candidatePath);
  if (project) return ctx.authorization.allowsProject(projectTargetWithWorkspaces(ctx, project));
  return false;
}

function allowsCwdAndOptionalRelative(
  ctx: SessionScopeResolver,
  cwd: string,
  relativePath?: string,
): boolean {
  if (!allowsRawPath(ctx, cwd)) return false;
  if (relativePath === undefined || relativePath === "") return true;
  const resolved = nodePath.resolve(cwd, relativePath);
  if (!ctx.authorization.allowsPath(resolved)) return false;
  if (!ctx.authorization.hasProjectOrWorkspaceConstraint()) return true;
  // When scoped to workspaceIds/projectIds, ensure relative segments cannot jump to another workspace.
  const ownerWs = ctx.getWorkspaceForPath(cwd);
  if (ownerWs && !ctx.authorization.allowsWorkspace(ownerWs)) return false;
  const targetWs = ctx.getWorkspaceForPath(resolved);
  if (targetWs) return ctx.authorization.allowsWorkspace(targetWs);
  return ownerWs !== undefined
    ? ctx.authorization.allowsPath(resolved) &&
        nodePath.relative(nodePath.resolve(ownerWs.cwd ?? cwd), resolved).startsWith("..") === false
    : allowsRawPath(ctx, resolved);
}

function resolveProjectIdForCwd(
  ctx: SessionScopeResolver,
  cwd: string | undefined,
): string | null | undefined {
  if (!cwd) return undefined;
  return ctx.getWorkspaceForPath(cwd)?.projectId ?? ctx.getProjectForPath(cwd)?.id;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function allowsLocationSync(ctx: SessionScopeResolver, target: ScopedLocationTarget): boolean {
  const enriched: ScopedLocationTarget = {
    ...target,
    projectId:
      target.projectId ??
      (target.workspaceId ? ctx.getWorkspace(target.workspaceId)?.projectId : undefined) ??
      resolveProjectIdForCwd(ctx, target.cwd ?? undefined),
  };
  return ctx.authorization.allowsAgent(enriched);
}

async function allowsAgentId(ctx: SessionScopeResolver, agentId: string): Promise<boolean> {
  const agent = await ctx.getAgent(agentId);
  if (!agent) return false;
  return allowsLocationSync(ctx, agent);
}

function allowsAgentIdSync(ctx: SessionScopeResolver, agentId: string): boolean {
  const agent = ctx.getAgentSync(agentId);
  if (!agent) return false;
  return allowsLocationSync(ctx, agent);
}

function allowsTerminalId(ctx: SessionScopeResolver, terminalId: string): boolean {
  const terminal = ctx.getTerminal(terminalId);
  if (!terminal) return false;
  return allowsLocationSync(ctx, terminal);
}

// Inbound RPCs whose responses are filtered lists/snapshots rather than single-resource reads.
const COLLECTION_READ_MESSAGES = new Set<string>([
  "project.list.request",
  "fetch_workspaces_request",
  "fetch_agents_request",
  "fetch_agent_history_request",
  "list_terminals_request",
  "subscribe_terminals_request",
  "unsubscribe_terminals_request",
  "workspace.archive.list.request",
  "workspace.archive.sync.request",
  "workspace.label.list.request",
  "paseo_worktree_list_request",
  "project.suggestions.request",
  "directory_suggestions_request",
  "session.events.set_subscription.request",
  "subscription.release.request",
  "fetch_recent_provider_sessions_request",
]);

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
  if (projectId && !allowsProjectId(ctx, projectId)) {
    return deny(`Project ${projectId} is outside session scope`);
  }
  if (targetPath && !allowsRawPath(ctx, targetPath)) {
    return deny(`Path ${targetPath} is outside session scope`);
  }
  if (!projectId && !targetPath) {
    return deny("workspace.create.request target is outside session scope");
  }
  return ALLOW;
}

const SINGLE_PATH_FS_MESSAGES = new Set<string>([
  "fs.entry.duplicate.request",
  "fs.entry.delete.request",
  "fs.file.write.request",
  "fs.file.subscribe.request",
  "file_explorer_request",
  "file_download_token_request",
]);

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
  return allowsCwdAndOptionalRelative(ctx, cwd, relPath) &&
    allowsCwdAndOptionalRelative(ctx, cwd, nextRel)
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
  return cwd && allowsCwdAndOptionalRelative(ctx, cwd, rel)
    ? ALLOW
    : deny("Filesystem path is outside session scope");
}

function checkFilesystemScope(
  type: string,
  record: Record<string, unknown>,
  ctx: SessionScopeResolver,
): ScopeCheckResult | undefined {
  if (type === "project.create_directory.request") {
    const parentPath = stringField(record, "parentPath");
    const name = stringField(record, "name");
    return parentPath && name && allowsCwdAndOptionalRelative(ctx, parentPath, name)
      ? ALLOW
      : deny("Target directory is outside session scope");
  }
  if (type === "project.github.clone.request") {
    const targetDirectory = stringField(record, "targetDirectory");
    return targetDirectory && allowsRawPath(ctx, targetDirectory)
      ? ALLOW
      : deny("Clone target directory is outside session scope");
  }
  if (type === "fs.entry.create.request") return checkFsCreateScope(record, ctx);
  if (type === "fs.entry.rename.request") return checkFsRenameScope(record, ctx);
  if (SINGLE_PATH_FS_MESSAGES.has(type)) {
    const cwd = stringField(record, "cwd");
    const relPath = typeof record.path === "string" ? record.path : undefined;
    return cwd && allowsCwdAndOptionalRelative(ctx, cwd, relPath)
      ? ALLOW
      : deny("Filesystem path is outside session scope");
  }
  if (type === "file.upload.request") {
    return deny("Unscoped file upload is not allowed under a scoped session");
  }
  return undefined;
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

async function checkCreateLocationScope(
  record: Record<string, unknown>,
  ctx: SessionScopeResolver,
  label: string,
  cwdOverride?: string,
): Promise<ScopeCheckResult> {
  const workspaceId = stringField(record, "workspaceId");
  const cwd = cwdOverride ?? stringField(record, "cwd");
  const agentId = stringField(record, "agentId");
  if (workspaceId && !allowsWorkspaceId(ctx, workspaceId)) {
    return deny(`Workspace ${workspaceId} is outside session scope`);
  }
  if (cwd && !allowsRawPath(ctx, cwd)) return deny(`Path ${cwd} is outside session scope`);
  if (label === "Terminal" && agentId && !(await allowsAgentId(ctx, agentId))) {
    return deny(`Agent ${agentId} is outside session scope`);
  }
  const hasTarget = Boolean(workspaceId || cwd || (label === "Terminal" && agentId));
  return hasTarget ? ALLOW : deny(`${label} target is outside session scope`);
}

function asIdArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [value];
}

async function checkCreateOrBatchScope(
  type: string,
  record: Record<string, unknown>,
  ctx: SessionScopeResolver,
): Promise<ScopeCheckResult | undefined> {
  if (type === "agent.create.request" || type === "create_agent_request") {
    const config = isObjectRecord(record.config) ? record.config : undefined;
    const cwd = config ? stringField(config, "cwd") : stringField(record, "cwd");
    return checkCreateLocationScope(record, ctx, "Agent creation", cwd);
  }
  if (type === "create_terminal_request") {
    return checkCreateLocationScope(record, ctx, "Terminal");
  }
  if (type === "agent.timeline.set_subscription.request" && Array.isArray(record.agentIds)) {
    return checkAllIds(record.agentIds, (id) => allowsAgentId(ctx, id), "Agent");
  }
  if (type === "close_items_request") {
    const wsCheck = await checkAllIds(
      Array.isArray(record.workspaceIds) ? record.workspaceIds : [],
      (id) => allowsWorkspaceId(ctx, id),
      "Workspace",
    );
    if (!wsCheck.allowed) return wsCheck;
    return checkAllIds(
      Array.isArray(record.agentIds) ? record.agentIds : [],
      (id) => allowsAgentId(ctx, id),
      "Agent",
    );
  }
  if (type === "workspace.clear_attention.request") {
    return checkAllIds(
      asIdArray(record.workspaceId),
      (id) => allowsWorkspaceId(ctx, id),
      "Workspace",
    );
  }
  if (type === "clear_agent_attention") {
    return checkAllIds(asIdArray(record.agentId), (id) => allowsAgentId(ctx, id), "Agent");
  }
  return undefined;
}

async function checkGenericTargetScope(
  record: Record<string, unknown>,
  ctx: SessionScopeResolver,
): Promise<ScopeCheckResult> {
  const projectId = stringField(record, "projectId");
  if (projectId && !allowsProjectId(ctx, projectId)) {
    return deny(`Project ${projectId} is outside session scope`);
  }
  const workspaceId = stringField(record, "workspaceId");
  if (workspaceId && !allowsWorkspaceId(ctx, workspaceId)) {
    return deny(`Workspace ${workspaceId} is outside session scope`);
  }
  const agentId = stringField(record, "agentId");
  if (agentId && !(await allowsAgentId(ctx, agentId))) {
    return deny(`Agent ${agentId} is outside session scope`);
  }
  const terminalId = stringField(record, "terminalId");
  if (terminalId && !allowsTerminalId(ctx, terminalId)) {
    return deny(`Terminal ${terminalId} is outside session scope`);
  }
  const args = isObjectRecord(record.args) ? record.args : undefined;
  if (args) {
    const argCheck = await checkGenericTargetScope(args, ctx);
    if (!argCheck.allowed) return argCheck;
  }
  for (const field of ["repoRoot", "cwd"] as const) {
    const value = stringField(record, field);
    if (value && !allowsRawPath(ctx, value)) return deny(`Path ${value} is outside session scope`);
  }
  const filePath = stringField(record, "filePath");
  if (filePath && nodePath.isAbsolute(filePath) && !allowsRawPath(ctx, filePath)) {
    return deny(`Path ${filePath} is outside session scope`);
  }
  return ALLOW;
}

/**
 * Checks whether an inbound message targets only resources inside the session's active
 * `SessionScope`. Unscoped sessions return `{ allowed: true }` immediately.
 */
export async function checkInboundScope(
  msg: SessionInboundMessage,
  ctx: SessionScopeResolver,
): Promise<ScopeCheckResult> {
  if (!ctx.authorization.hasScope()) return ALLOW;
  const type = msg.type;
  const record = msg as unknown as Record<string, unknown>;

  if (type === "workspace.create.request") return checkWorkspaceCreateScope(record, ctx);
  const fsResult = checkFilesystemScope(type, record, ctx);
  if (fsResult) return fsResult;
  const batchResult = await checkCreateOrBatchScope(type, record, ctx);
  if (batchResult) return batchResult;

  if (COLLECTION_READ_MESSAGES.has(type)) {
    const workspaceId = stringField(record, "workspaceId");
    const cwd = stringField(record, "cwd");
    const repoRoot = stringField(record, "repoRoot");
    if (workspaceId && !allowsWorkspaceId(ctx, workspaceId)) {
      return deny(`Workspace ${workspaceId} is outside session scope`);
    }
    if (cwd && !allowsRawPath(ctx, cwd)) return deny(`Path ${cwd} is outside session scope`);
    if (repoRoot && !allowsRawPath(ctx, repoRoot)) {
      return deny(`Path ${repoRoot} is outside session scope`);
    }
    return ALLOW;
  }

  return checkGenericTargetScope(record, ctx);
}

function allowIfDefined(value: string | undefined, predicate: (id: string) => boolean): boolean {
  return value !== undefined && predicate(value);
}

function filterArchiveOutbound(
  msg: SessionOutboundMessage,
  ctx: SessionScopeResolver,
): SessionOutboundMessage | null | undefined {
  if (msg.type === "workspace.archive.list.response") {
    const workspaces = msg.payload.workspaces.filter((ws) =>
      ctx.authorization.allowsWorkspace({
        id: ws.workspaceId,
        projectId: ws.projectId,
        cwd: ctx.getWorkspace(ws.workspaceId)?.cwd,
      }),
    );
    return { ...msg, payload: { ...msg.payload, workspaces } };
  }
  if (msg.type === "workspace.archive.sync.response") {
    const items = (
      msg.payload as {
        items?: readonly { workspaceId: string; projectId?: string | null; cwd?: string }[];
      }
    ).items;
    if (!Array.isArray(items)) return msg;
    const filtered = items.filter((item) =>
      ctx.authorization.allowsWorkspace({
        id: item.workspaceId,
        projectId: item.projectId,
        cwd: item.cwd,
      }),
    );
    return { ...msg, payload: { ...msg.payload, items: filtered } } as SessionOutboundMessage;
  }
  if (msg.type === "workspace.archive.update") {
    const payload = msg.payload as {
      op?: { item?: { workspaceId: string; projectId?: string | null; cwd?: string }; id?: string };
    };
    if (payload.op?.item) {
      return ctx.authorization.allowsWorkspace({
        id: payload.op.item.workspaceId,
        projectId: payload.op.item.projectId,
        cwd: payload.op.item.cwd,
      })
        ? msg
        : null;
    }
    return allowIfDefined(payload.op?.id, (id) => allowsWorkspaceId(ctx, id)) ? msg : null;
  }
  return undefined;
}

function filterProjectAndWorkspaceOutbound(
  msg: SessionOutboundMessage,
  ctx: SessionScopeResolver,
): SessionOutboundMessage | null | undefined {
  if (msg.type === "project.list.response") {
    const projects = msg.payload.projects.filter((project) =>
      ctx.authorization.allowsProject(
        projectTargetWithWorkspaces(ctx, {
          id: project.projectId,
          path: project.projectRootPath,
        }),
      ),
    );
    return { ...msg, payload: { ...msg.payload, projects } };
  }
  if (msg.type === "project.update") {
    if (msg.payload.kind === "upsert") {
      const project = msg.payload.project;
      return ctx.authorization.allowsProject(
        projectTargetWithWorkspaces(ctx, {
          id: project.projectId,
          path: project.projectRootPath,
        }),
      )
        ? msg
        : null;
    }
    return allowsProjectId(ctx, msg.payload.projectId) ? msg : null;
  }
  if (msg.type === "fetch_workspaces_response") {
    const entries = msg.payload.entries.filter((workspace) =>
      ctx.authorization.allowsWorkspace({
        id: workspace.id,
        projectId: workspace.projectId,
        cwd: workspace.workspaceDirectory,
      }),
    );
    const emptyProjects = msg.payload.emptyProjects.filter((project) =>
      ctx.authorization.allowsProject(
        projectTargetWithWorkspaces(ctx, {
          id: project.projectId,
          path: project.projectRootPath,
        }),
      ),
    );
    return { ...msg, payload: { ...msg.payload, entries, emptyProjects } };
  }
  if (msg.type === "workspace_update") {
    if (msg.payload.kind === "upsert") {
      const workspace = msg.payload.workspace;
      return ctx.authorization.allowsWorkspace({
        id: workspace.id,
        projectId: workspace.projectId,
        cwd: workspace.workspaceDirectory,
      })
        ? msg
        : null;
    }
    return allowsWorkspaceId(ctx, msg.payload.id) ? msg : null;
  }
  if (msg.type === "workspace.create.update") {
    const wsId = (msg.payload as { workspaceId?: string }).workspaceId;
    return allowIfDefined(wsId, (id) => allowsWorkspaceId(ctx, id)) ? msg : null;
  }
  if (msg.type === "workspace_setup_progress" || msg.type === "script_status_update") {
    return allowsWorkspaceId(ctx, msg.payload.workspaceId) ? msg : null;
  }
  return filterArchiveOutbound(msg, ctx);
}

const AGENT_ID_OUTBOUND_TYPES = new Set<string>([
  "agent_stream",
  "agent_attention_required",
  "agent_permission_request",
  "agent_permission_resolved",
  "agent_archived",
  "agent_deleted",
  "agent.timeline.replacement",
  "agent.timeline.rewind",
  "agent.background_work.update",
]);

function filterAgentKeyedOutbound(
  msg: SessionOutboundMessage,
  ctx: SessionScopeResolver,
): SessionOutboundMessage | null | undefined {
  if (AGENT_ID_OUTBOUND_TYPES.has(msg.type)) {
    const agentId = (msg as { payload?: { agentId?: string } }).payload?.agentId;
    return allowIfDefined(agentId, (id) => allowsAgentIdSync(ctx, id)) ? msg : null;
  }
  if (msg.type === "agent.create.update") {
    const payload = msg.payload as { workspaceId?: string; agentId?: string };
    if (payload.workspaceId) return allowsWorkspaceId(ctx, payload.workspaceId) ? msg : null;
    return allowIfDefined(payload.agentId, (id) => allowsAgentIdSync(ctx, id)) ? msg : null;
  }
  if (msg.type === "agent.queue.update") {
    const agentId = (msg.payload as { key?: { agentId?: string } }).key?.agentId;
    return allowIfDefined(agentId, (id) => allowsAgentIdSync(ctx, id)) ? msg : null;
  }
  if (msg.type === "agent.archive.update") {
    const wsId = (msg.payload as { key?: { workspaceId?: string } }).key?.workspaceId;
    return allowIfDefined(wsId, (id) => allowsWorkspaceId(ctx, id)) ? msg : null;
  }
  return undefined;
}

function filterAgentOutbound(
  msg: SessionOutboundMessage,
  ctx: SessionScopeResolver,
): SessionOutboundMessage | null | undefined {
  if (msg.type === "fetch_agents_response" || msg.type === "fetch_agent_history_response") {
    const entries = msg.payload.entries.filter((entry) =>
      allowsLocationSync(ctx, { workspaceId: entry.agent.workspaceId, cwd: entry.agent.cwd }),
    );
    return { ...msg, payload: { ...msg.payload, entries } };
  }
  if (msg.type === "agent_update") {
    if (msg.payload.kind === "upsert") {
      return allowsLocationSync(ctx, {
        workspaceId: msg.payload.agent.workspaceId,
        cwd: msg.payload.agent.cwd,
      })
        ? msg
        : null;
    }
    return allowsAgentIdSync(ctx, msg.payload.agentId) ? msg : null;
  }
  if (msg.type === "agent_status") {
    return allowsLocationSync(ctx, {
      workspaceId: msg.payload.info.workspaceId,
      cwd: msg.payload.info.cwd,
    })
      ? msg
      : null;
  }
  if (msg.type === "agent.provider_subagents.update") {
    const parentAgentId =
      msg.payload.kind === "upsert"
        ? msg.payload.subagent.parentAgentId
        : msg.payload.parentAgentId;
    return allowsAgentIdSync(ctx, parentAgentId) ? msg : null;
  }
  return filterAgentKeyedOutbound(msg, ctx);
}

function filterTerminalAndPathOutbound(
  msg: SessionOutboundMessage,
  ctx: SessionScopeResolver,
): SessionOutboundMessage | null | undefined {
  if (msg.type === "list_terminals_response") {
    const terminals = msg.payload.terminals.filter((terminal) => {
      const resolved = ctx.getTerminal(terminal.id);
      return allowsLocationSync(ctx, {
        workspaceId: resolved?.workspaceId,
        cwd: resolved?.cwd ?? terminal.cwd,
      });
    });
    return { ...msg, payload: { ...msg.payload, terminals } };
  }
  if (msg.type === "terminals_changed") {
    const workspaceId = msg.payload.workspaceId;
    if (workspaceId && !allowsWorkspaceId(ctx, workspaceId)) return null;
    const terminals = msg.payload.terminals.filter((terminal) => {
      const resolved = ctx.getTerminal(terminal.id);
      return allowsLocationSync(ctx, {
        workspaceId: resolved?.workspaceId ?? workspaceId,
        cwd: resolved?.cwd ?? terminal.cwd,
      });
    });
    return { ...msg, payload: { ...msg.payload, terminals } };
  }
  if (msg.type === "terminal_stream_exit") {
    return allowsTerminalId(ctx, msg.payload.terminalId) ? msg : null;
  }
  if (msg.type === "terminal_attention_required") {
    return allowsLocationSync(ctx, {
      workspaceId: msg.payload.workspaceId,
      cwd: msg.payload.cwd,
    })
      ? msg
      : null;
  }
  if (msg.type === "checkout_status_update" || msg.type === "checkout_diff_update") {
    return allowsRawPath(ctx, msg.payload.cwd) ? msg : null;
  }
  if (msg.type === "fs.file.update") {
    return allowsCwdAndOptionalRelative(ctx, msg.payload.version.cwd, msg.payload.version.path)
      ? msg
      : null;
  }
  if (msg.type === "directory_suggestions_response") {
    const entries = msg.payload.entries.filter((entry) => allowsRawPath(ctx, entry.path));
    return { ...msg, payload: { ...msg.payload, entries } };
  }
  if (msg.type === "project.suggestions.response") {
    const suggestions = msg.payload.suggestions.filter((suggestion) =>
      allowsRawPath(ctx, suggestion.rootPath),
    );
    return { ...msg, payload: { ...msg.payload, suggestions } };
  }
  return undefined;
}

/**
 * Filters or drops outbound broadcasts and collection responses so a scoped session never learns
 * IDs, titles, paths, or deltas for out-of-scope projects, workspaces, agents, or terminals.
 */
export function filterOutboundScope(
  msg: SessionOutboundMessage,
  ctx: SessionScopeResolver,
): SessionOutboundMessage | null {
  if (!ctx.authorization.hasScope()) return msg;
  const projectOrWs = filterProjectAndWorkspaceOutbound(msg, ctx);
  if (projectOrWs !== undefined) return projectOrWs;
  const agent = filterAgentOutbound(msg, ctx);
  if (agent !== undefined) return agent;
  const terminalOrPath = filterTerminalAndPathOutbound(msg, ctx);
  if (terminalOrPath !== undefined) return terminalOrPath;
  return msg;
}
