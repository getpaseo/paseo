import type { FormInfo, FormValue } from "@opencode/client";
import type { V2Api } from "./api.js";

import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../../../agent-sdk-types.js";
import { questionDecision, readQuestionAnswer } from "../../question-decisions.js";
import { splitMultiSelectAnswer } from "../../question-card-answer.js";
import type { SessionMcp } from "./session-mcp.js";
import { isOpenCodeNotFound } from "../http-error.js";

// OpenCode drops a pending request without a reply event when the tool call that asked is
// interrupted. Paseo resolves its copy the same way OpenCode resolved the original: unanswered.
const DROPPED: AgentPermissionResponse = {
  behavior: "deny",
  message: "OpenCode no longer has this request.",
};

function formQuestions(form: FormInfo) {
  return form.fields.map((field) => ({
    id: field.key,
    header: field.title ?? field.key,
    question: field.description ?? field.title ?? field.key,
    options: "options" in field ? field.options : [],
    multiSelect: field.type === "multiselect",
    allowOther: "custom" in field && field.custom === true,
  }));
}

export class SessionPermissions {
  private readonly pending = new Map<string, AgentPermissionRequest>();
  private readonly permissionOwners = new Map<string, string>();
  private readonly forms = new Map<string, FormInfo>();
  private readonly replying = new Set<string>();
  constructor(
    private readonly getClient: () => V2Api,
    private readonly id: string,
    private readonly config: AgentSessionConfig,
    private readonly emit: (event: AgentStreamEvent) => void,
    private readonly mcp?: Pick<SessionMcp, "identify">,
  ) {}
  observe(event: import("@opencode/client").OpenCodeEvent) {
    if (event.type === "permission.replied") {
      this.resolvePending(event.data.requestID, {
        behavior: event.data.reply === "reject" ? "deny" : "allow",
      });
    }
    if (event.type === "form.replied" || event.type === "form.cancelled") {
      if (this.replying.has(event.data.id)) return;
      const form = this.forms.get(event.data.id);
      if (form && form.sessionID === event.data.sessionID) {
        this.recordForm(form, event.type === "form.replied" ? event.data.answer : undefined);
      }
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
      const form = this.forms.get(requestId);
      if (form) this.recordForm(form);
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
      if (response.behavior === "deny") {
        await this.getClient().session.form.cancel({ sessionID: form.sessionID, formID: form.id });
        this.recordForm(form);
      } else {
        const questions = formQuestions(form);
        const answer: Record<string, FormValue> = {};
        for (const [index, field] of form.fields.entries()) {
          const value = readQuestionAnswer(response.updatedInput, questions, index);
          const normalized = formAnswer(field, value);
          if (normalized !== undefined) answer[field.key] = normalized;
        }
        await this.getClient().session.form.reply({
          sessionID: form.sessionID,
          formID: form.id,
          answer,
        });
        this.recordForm(form, answer);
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
    const [permissions, forms] = await Promise.all([
      this.getClient().permission.list({ sessionID }),
      this.getClient().session.form.list({ sessionID }),
    ]);
    const live = new Set([...permissions, ...forms].map((request) => request.id));
    for (const id of this.pending.keys()) {
      if (live.has(id) || this.replying.has(id) || !this.isOwnedBy(id, sessionID)) continue;
      const form = this.forms.get(id);
      if (form) this.recordForm(form);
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
          questions: formQuestions(form),
        },
      };
      this.forms.set(form.id, form);
      this.pending.set(form.id, pending);
      this.emit({ type: "permission_requested", provider: "opencode", request: pending });
    }
  }
  private recordForm(form: FormInfo, answer?: Record<string, FormValue>): void {
    if (form.sessionID !== this.id || form.metadata?.kind !== "question") return;
    const tool = form.metadata?.tool;
    const toolId =
      tool && typeof tool === "object" && !Array.isArray(tool)
        ? (tool.callID ?? tool.id)
        : undefined;
    if (tool !== undefined && typeof toolId !== "string") return;
    this.emit({
      type: "timeline",
      provider: "opencode",
      item: {
        type: "tool_call",
        name: "question",
        callId: typeof toolId === "string" ? toolId : `form-${form.id}`,
        status: answer ? "completed" : "canceled",
        error: null,
        detail: { type: "plain_text", text: form.title },
        metadata: {
          questionDecisions: formQuestions(form).map((question, index) => {
            const value = answer?.[question.id];
            const values = Array.isArray(value) ? value : [value];
            return questionDecision(
              typeof toolId === "string" ? String(index) : question.id,
              question.question,
              value === undefined ? undefined : values.map(String),
              answer ? "unresolved" : "cancelled",
            );
          }),
        },
      },
    });
  }
  resolvePending(requestId: string, resolution: AgentPermissionResponse) {
    if (!this.pending.delete(requestId)) return;
    this.forms.delete(requestId);
    this.permissionOwners.delete(requestId);
    this.emit({ type: "permission_resolved", provider: "opencode", requestId, resolution });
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
