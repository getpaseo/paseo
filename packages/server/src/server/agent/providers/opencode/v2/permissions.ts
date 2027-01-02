import type { FormInfo, FormValue } from "@opencode/client";
import type { V2Api } from "./api.js";

import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../../../agent-sdk-types.js";
import { splitMultiSelectAnswer } from "../../question-card-answer.js";
import { openCodeMcpServerPrefix, type SessionMcp } from "./session-mcp.js";
import { isOpenCodeNotFound } from "../http-error.js";

// OpenCode drops a pending request without a reply event when the tool call that asked is
// interrupted. Paseo resolves its copy the same way OpenCode resolved the original: unanswered.
const DROPPED: AgentPermissionResponse = {
  behavior: "deny",
  message: "OpenCode no longer has this request.",
};

/** OpenCode owns MCP elicitation forms with this sentinel session id, not a real session. */
export const GLOBAL_FORM_SESSION_ID = "global";

// Global MCP elicitation forms name only their server, never the session that asked. Two sessions
// in the same directory may both run a tool from that server, so a matching running server cannot
// prove ownership. Track every session's running tool names per directory and claim a global form
// only when this session is the sole owner of its server; ambiguous forms stay unclaimed.
const runningToolNamesByLocation = new Map<string, Map<string, readonly string[]>>();

export class SessionPermissions {
  private readonly pending = new Map<string, AgentPermissionRequest>();
  private readonly permissionOwners = new Map<string, string>();
  private readonly formOwners = new Map<string, string>();
  private readonly forms = new Map<string, FormInfo>();
  private readonly replying = new Set<string>();
  constructor(
    private readonly getClient: () => V2Api,
    private readonly id: string,
    private readonly config: AgentSessionConfig,
    private readonly emit: (event: AgentStreamEvent) => void,
    private readonly mcp?: Pick<SessionMcp, "identify">,
    private readonly hasRunningToolForServer?: (server: string) => boolean,
    private readonly runningToolNames?: () => readonly string[],
  ) {}
  dispose() {
    const sessions = runningToolNamesByLocation.get(this.config.cwd);
    sessions?.delete(this.id);
    if (sessions && sessions.size === 0) runningToolNamesByLocation.delete(this.config.cwd);
  }
  observe(event: import("@opencode/client").OpenCodeEvent) {
    if (event.type === "permission.replied") {
      this.resolvePending(event.data.requestID, {
        behavior: event.data.reply === "reject" ? "deny" : "allow",
      });
    }
    if (event.type === "form.replied" || event.type === "form.cancelled") {
      this.resolvePending(event.data.id, {
        behavior: event.type === "form.cancelled" ? "deny" : "allow",
      });
    }
  }
  list() {
    return [...this.pending.values()];
  }
  isOwnedBy(requestId: string, sessionID: string) {
    return (
      this.forms.get(requestId)?.sessionID === sessionID ||
      this.formOwners.get(requestId) === sessionID ||
      this.permissionOwners.get(requestId) === sessionID
    );
  }
  hasPendingForSession(sessionID: string): boolean {
    for (const requestId of this.pending.keys()) {
      if (this.isOwnedBy(requestId, sessionID)) return true;
    }
    return false;
  }
  isQuestionOwnedBy(requestId: string, sessionID: string): boolean {
    return this.pending.get(requestId)?.kind === "question" && this.isOwnedBy(requestId, sessionID);
  }
  hasPendingQuestionForSession(sessionID: string): boolean {
    for (const requestId of this.pending.keys()) {
      if (this.isQuestionOwnedBy(requestId, sessionID)) return true;
    }
    return false;
  }
  async respondToPermission(requestId: string, response: AgentPermissionResponse) {
    this.replying.add(requestId);
    try {
      await this.reply(requestId, response);
    } catch (error) {
      if (!isOpenCodeNotFound(error)) throw error;
      this.resolvePending(requestId, DROPPED);
      return;
    } finally {
      this.replying.delete(requestId);
    }
    this.resolvePending(requestId, response);
  }
  private async reply(requestId: string, response: AgentPermissionResponse) {
    const form = this.forms.get(requestId);
    if (form) {
      if (response.behavior === "deny")
        await this.getClient().session.form.cancel({ sessionID: form.sessionID, formID: form.id });
      else {
        const raw = response.updatedInput?.answers;
        const answer: Record<string, FormValue> = {};
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
          throw new Error("OpenCode question response requires answers");
        for (const field of form.fields) {
          const value: unknown =
            Reflect.get(raw, field.key) ?? Reflect.get(raw, field.title ?? field.key);
          const normalized = formAnswer(field, value);
          if (normalized !== undefined) answer[field.key] = normalized;
        }
        await this.getClient().session.form.reply({
          sessionID: form.sessionID,
          formID: form.id,
          answer,
        });
      }
      this.forms.delete(requestId);
    } else {
      await this.getClient().permission.reply({
        sessionID: this.permissionOwners.get(requestId) ?? this.id,
        requestID: requestId,
        decision: permissionReply(response),
        ...(response.behavior === "deny" && response.message !== undefined
          ? { message: response.message }
          : {}),
      });
    }
  }
  async reconcile(sessionID: string) {
    const [permissions, sessionForms, locationForms] = await Promise.all([
      this.getClient().permission.list({ sessionID }),
      this.getClient().session.form.list({ sessionID }),
      // MCP elicitation forms belong to the location, not to a session. Only the agent
      // whose session is reconciling may claim them, and only while its own tool call
      // from the form's MCP server is still running.
      sessionID === this.id
        ? this.getClient().form.list({ location: { directory: this.config.cwd } })
        : Promise.resolve(undefined),
    ]);
    const forms = [
      ...sessionForms.filter((form) => form.sessionID !== GLOBAL_FORM_SESSION_ID),
      ...this.surfacedGlobalForms(locationForms?.data ?? []),
    ];
    const live = new Set([...permissions, ...forms].map((request) => request.id));
    for (const id of this.pending.keys()) {
      if (live.has(id) || this.replying.has(id) || !this.isOwnedBy(id, sessionID)) continue;
      this.resolvePending(id, DROPPED);
    }
    for (const request of permissions) {
      if (this.pending.has(request.id)) continue;
      const mcp = this.mcp?.identify(request.action);
      const pending: AgentPermissionRequest = {
        id: request.id,
        provider: "opencode",
        kind: "tool",
        name: request.action,
        ...(mcp ? { mcp } : {}),
        description: request.message ?? request.resources.join("\n"),
        actions: [
          { id: "once", label: "Allow once", behavior: "allow" },
          { id: "always", label: "Always allow", behavior: "allow" },
          { id: "reject", label: "Deny", behavior: "deny" },
        ],
      };
      this.pending.set(request.id, pending);
      this.permissionOwners.set(request.id, sessionID);
      if (this.config.providerOptions?.["auto_accept"] === true)
        await this.respondToPermission(request.id, { behavior: "allow" });
      else this.emit({ type: "permission_requested", provider: "opencode", request: pending });
    }
    for (const form of forms) {
      if (this.pending.has(form.id)) continue;
      const pending: AgentPermissionRequest = {
        id: form.id,
        provider: "opencode",
        name: "question",
        kind: "question",
        title: form.title,
        input: {
          questions: form.fields.map((field) => ({
            header: field.title ?? field.key,
            question: field.description ?? field.title ?? field.key,
            options: "options" in field ? field.options : undefined,
            multiSelect: field.type === "multiselect",
            allowOther: "custom" in field && field.custom === true,
          })),
        },
      };
      this.forms.set(form.id, form);
      this.formOwners.set(form.id, sessionID);
      this.pending.set(form.id, pending);
      this.emit({ type: "permission_requested", provider: "opencode", request: pending });
    }
  }
  resolvePending(requestId: string, resolution: AgentPermissionResponse) {
    if (!this.pending.delete(requestId)) return;
    this.forms.delete(requestId);
    this.formOwners.delete(requestId);
    this.permissionOwners.delete(requestId);
    this.emit({ type: "permission_resolved", provider: "opencode", requestId, resolution });
  }
  private publishRunningToolNames() {
    const names = this.runningToolNames?.() ?? [];
    const sessions = runningToolNamesByLocation.get(this.config.cwd);
    if (names.length === 0) {
      sessions?.delete(this.id);
      if (sessions && sessions.size === 0) runningToolNamesByLocation.delete(this.config.cwd);
      return;
    }
    if (sessions) sessions.set(this.id, [...names]);
    else runningToolNamesByLocation.set(this.config.cwd, new Map([[this.id, [...names]]]));
  }
  private soleRunningToolOwner(server: string): boolean {
    const prefix = openCodeMcpServerPrefix(server);
    const sessions = runningToolNamesByLocation.get(this.config.cwd);
    if (!sessions?.has(this.id)) return false;
    let owners = 0;
    for (const [sessionID, names] of sessions) {
      if (!names.some((name) => name.startsWith(prefix))) continue;
      owners += 1;
      if (sessionID !== this.id) return false;
    }
    return owners === 1;
  }
  private surfacedGlobalForms(forms: readonly FormInfo[]): FormInfo[] {
    this.publishRunningToolNames();
    return forms.filter((form) => {
      if (form.sessionID !== GLOBAL_FORM_SESSION_ID) return false;
      // URL-mode elicitations need a link in the question card; this bridge handles
      // form-mode elicitations only.
      if (!form.fields.every((field) => field.type !== "external")) return false;
      const server = form.metadata?.["server"];
      if (typeof server !== "string" || server.length === 0) return false;
      if (this.hasRunningToolForServer?.(server) !== true) return false;
      return this.soleRunningToolOwner(server);
    });
  }
}
function permissionReply(response: AgentPermissionResponse): "reject" | "once" | "always" {
  if (response.behavior === "deny") return "reject";
  return response.selectedActionId === "always" ? "always" : "once";
}

function formAnswer(field: FormInfo["fields"][number], value: unknown): FormValue | undefined {
  if (value === undefined) return undefined;
  if (field.type === "external") return undefined;
  const labelValue = (label: string) => {
    const options = "options" in field ? field.options : undefined;
    return (
      options?.find((option) => option.value === label)?.value ??
      options?.find((option) => option.label === label)?.value ??
      label
    );
  };
  if (field.type === "multiselect") {
    const selected = multiSelectAnswer(field, value);
    if (selected) return selected.map(labelValue);
  } else if (field.type === "string" && typeof value === "string") {
    return labelValue(value);
  } else if (field.type === "boolean") {
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false") return false;
  } else if (field.type === "number" || field.type === "integer") {
    const numeric = typeof value === "string" && value.trim() ? Number(value) : value;
    if (
      typeof numeric === "number" &&
      Number.isFinite(numeric) &&
      (field.type !== "integer" || Number.isInteger(numeric))
    )
      return numeric;
  }
  throw new Error(`Invalid answer for OpenCode question ${field.key}`);
}

type MultiSelectField = Extract<FormInfo["fields"][number], { type: "multiselect" }>;

function multiSelectAnswer(field: MultiSelectField, value: unknown): string[] | undefined {
  if (Array.isArray(value) && value.every((item: unknown) => typeof item === "string"))
    return value;
  if (typeof value !== "string") return undefined;
  const { selected, custom } = splitMultiSelectAnswer(
    value,
    field.options.map((option) => option.label),
  );
  if (custom === null) return selected;
  return field.custom === true ? [...selected, custom] : undefined;
}
