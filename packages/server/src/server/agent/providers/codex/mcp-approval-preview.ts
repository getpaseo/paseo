import type { AgentPermissionActionPreview } from "@getpaseo/protocol/agent-types";
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function codexMcpApprovalPreviewEnabled(): boolean {
  return process.env.PASEO_CODEX_MCP_APPROVAL_PREVIEW === "1";
}

export function projectCodexMcpApproval({
  server,
  tool,
  meta,
  mode,
  threadId,
  turnId,
  currentThreadId,
  currentTurnId,
  configuredServer,
}: {
  server: string;
  tool?: string;
  meta: unknown;
  mode: string;
  threadId: string;
  turnId?: string | null;
  currentThreadId: string | null;
  currentTurnId: string | null;
  configuredServer: boolean;
}): AgentPermissionActionPreview | undefined {
  if (
    !codexMcpApprovalPreviewEnabled() ||
    mode !== "form" ||
    threadId !== currentThreadId ||
    (turnId != null && turnId !== currentTurnId) ||
    configuredServer
  ) {
    return undefined;
  }

  // App-server also forwards forms sent by MCP servers. Use the hosted registration
  // and connector identity together, rather than trusting an approval marker alone.
  if (
    server !== "codex_apps" ||
    tool !== "clay_for_reps.run_subroutine_direct" ||
    !isRecord(meta) ||
    meta.source !== "connector" ||
    meta.connector_id !== "asdk_app_69377d07cd9c8191a988f06f15b8c674"
  ) {
    return undefined;
  }

  return projectToolParams(meta.tool_params);
}

function projectToolParams(params: unknown): AgentPermissionActionPreview {
  if (!isRecord(params)) return { source: "codex_approval", coverage: "unavailable" };

  // Pick only known fields. Never traverse arbitrary keys or serialize provider
  // parameters to measure them. The fixed result shape is well below 2 KiB.
  const preview: AgentPermissionActionPreview = { source: "codex_approval", coverage: "partial" };
  const routine = params.subroutine_id;
  if (typeof routine === "string") {
    if (routine.length > 128 || Buffer.byteLength(routine) > 128) {
      preview.truncated = true;
    } else if (/^workflow:wf_[A-Za-z0-9]{1,64}$/.test(routine)) {
      preview.routine = routine;
    }
  }

  if (Array.isArray(params.inputs)) {
    preview.inputCount = params.inputs.length;
    if (params.inputs.length > 1) preview.truncated = true;
    const input: unknown = params.inputs.length === 1 ? params.inputs[0] : undefined;
    if (isRecord(input) && typeof input.contact_allowed === "boolean") {
      preview.contactAllowed = input.contact_allowed;
    }
  }
  return preview;
}
