import { z } from "zod";

export const OmpThinkingLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "persistent",
  "auto",
]);

export const OmpImageContentSchema = z
  .object({ type: z.literal("image"), data: z.string(), mimeType: z.string() })
  .passthrough();
export const OmpTextContentSchema = z
  .object({ type: z.literal("text"), text: z.string() })
  .passthrough();
export const OmpThinkingContentSchema = z
  .object({ type: z.literal("thinking"), thinking: z.string() })
  .passthrough();
export const OmpToolCallContentSchema = z
  .object({
    type: z.literal("toolCall"),
    id: z.string(),
    name: z.string(),
    arguments: z.unknown(),
    intent: z.string().optional(),
  })
  .passthrough();

export const OmpAssistantContentSchema = z.discriminatedUnion("type", [
  OmpTextContentSchema,
  OmpThinkingContentSchema,
  OmpToolCallContentSchema,
]);

const OmpUserMessageSchema = z
  .object({
    role: z.literal("user"),
    content: z.union([z.string(), z.array(z.union([OmpTextContentSchema, OmpImageContentSchema]))]),
  })
  .passthrough();
// OMP injects hidden developer messages, such as rule-violation reminders, into a run.
const OmpDeveloperMessageSchema = z
  .object({
    role: z.literal("developer"),
    content: z.union([z.string(), z.array(z.union([OmpTextContentSchema, OmpImageContentSchema]))]),
  })
  .passthrough();
const OmpCustomMessageSchema = z
  .object({
    role: z.literal("custom"),
    content: z.union([z.string(), z.array(z.union([OmpTextContentSchema, OmpImageContentSchema]))]),
  })
  .passthrough();
const OmpAssistantMessageSchema = z
  .object({
    role: z.literal("assistant"),
    content: z.array(OmpAssistantContentSchema),
    provider: z.string().optional(),
    model: z.string().optional(),
    responseId: z.string().optional(),
    responseModel: z.string().optional(),
    errorMessage: z.string().nullable().optional(),
    stopReason: z.string().optional(),
  })
  .passthrough();
const OmpToolResultMessageSchema = z
  .object({
    role: z.literal("toolResult"),
    toolCallId: z.string(),
    toolName: z.string(),
    content: z.unknown(),
    isError: z.boolean().optional(),
    details: z.unknown().optional(),
  })
  .passthrough();
const OmpBashExecutionMessageSchema = z
  .object({
    role: z.literal("bashExecution"),
    command: z.string(),
    output: z.string().optional(),
    exitCode: z.number().nullable().optional(),
    cancelled: z.boolean().optional(),
    timestamp: z.number(),
  })
  .passthrough();
// Roles Paseo does not render. They are listed so that a frame carrying one, such as
// agent_end, still parses; every role in OMP's RPC AgentMessage must appear in the union.
const OmpPythonExecutionMessageSchema = z
  .object({ role: z.literal("pythonExecution") })
  .passthrough();
const OmpHookMessageSchema = z.object({ role: z.literal("hookMessage") }).passthrough();
const OmpBranchSummaryMessageSchema = z.object({ role: z.literal("branchSummary") }).passthrough();
const OmpCompactionSummaryMessageSchema = z
  .object({ role: z.literal("compactionSummary") })
  .passthrough();
const OmpFileMentionMessageSchema = z.object({ role: z.literal("fileMention") }).passthrough();

export const OmpAgentMessageSchema = z.discriminatedUnion("role", [
  OmpUserMessageSchema,
  OmpDeveloperMessageSchema,
  OmpCustomMessageSchema,
  OmpAssistantMessageSchema,
  OmpToolResultMessageSchema,
  OmpBashExecutionMessageSchema,
  OmpPythonExecutionMessageSchema,
  OmpHookMessageSchema,
  OmpBranchSummaryMessageSchema,
  OmpCompactionSummaryMessageSchema,
  OmpFileMentionMessageSchema,
]);

export const OmpModelThinkingSchema = z
  .object({
    mode: z.string().optional(),
    efforts: z.array(z.string()).optional(),
    defaultLevel: z.string().optional(),
    effortMap: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

export const OmpModelSchema = z
  .object({
    provider: z.string(),
    id: z.string(),
    name: z.string().optional(),
    reasoning: z.boolean().optional(),
    thinking: OmpModelThinkingSchema.optional(),
    contextWindow: z.number().nullable().optional(),
    maxTokens: z.number().nullable().optional(),
    api: z.string().optional(),
    baseUrl: z.string().optional(),
    input: z.array(z.string()).optional(),
    cost: z.record(z.string(), z.unknown()).optional(),
    compat: z.unknown().optional(),
  })
  .passthrough();

const OmpContextUsageSchema = z
  .object({
    tokens: z.number().nullable().optional(),
    contextWindow: z.number().nullable().optional(),
    percent: z.number().nullable().optional(),
  })
  .passthrough();

export const OmpSessionStateSchema = z
  .object({
    model: OmpModelSchema.nullable().optional(),
    thinkingLevel: OmpThinkingLevelSchema.optional(),
    isStreaming: z.boolean(),
    isCompacting: z.boolean(),
    hasPendingAsyncWork: z.boolean().optional(),
    isSettled: z.boolean().optional(),
    autoCompactionEnabled: z.boolean().optional(),
    fastModeEnabled: z.boolean().optional(),
    fastModeActive: z.boolean().optional(),
    sessionFile: z.string().optional(),
    sessionId: z.string(),
    sessionName: z.string().optional(),
    messageCount: z.number().int().nonnegative(),
    queuedMessageCount: z.number().int().nonnegative(),
    contextUsage: OmpContextUsageSchema.optional(),
    todoPhases: z.unknown().optional(),
  })
  .passthrough();

export const OmpSessionStatsSchema = z
  .object({
    tokens: z
      .object({
        input: z.number().optional(),
        output: z.number().optional(),
        cacheRead: z.number().optional(),
        cacheWrite: z.number().optional(),
        total: z.number().optional(),
      })
      .passthrough()
      .optional(),
    cost: z.number().optional(),
    toolCalls: z.number().optional(),
    // Copilot bills by request rather than by token.
    premiumRequests: z.number().optional(),
    contextUsage: OmpContextUsageSchema.optional(),
  })
  .passthrough();

export const OmpRpcSlashCommandSchema = z
  .object({
    name: z.string(),
    description: z.string().optional(),
    source: z.string().optional(),
    sourceInfo: z.record(z.string(), z.unknown()).optional(),
    input: z.object({ hint: z.string().optional() }).passthrough().nullable().optional(),
    subcommands: z.array(z.object({ name: z.string() }).passthrough()).optional(),
  })
  .passthrough();

export const OmpAgentToolResultSchema = z
  .object({
    content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()),
    details: z.unknown().optional(),
    isError: z.boolean().optional(),
  })
  .passthrough();

export const OmpRpcHostToolDefinitionSchema = z
  .object({
    name: z.string(),
    label: z.string().optional(),
    description: z.string(),
    loadMode: z.enum(["essential", "discoverable"]).optional(),
    parameters: z.record(z.string(), z.unknown()),
    hidden: z.boolean().optional(),
  })
  .passthrough();
export const OmpRpcHostToolCallRequestSchema = z
  .object({
    type: z.literal("host_tool_call"),
    id: z.string(),
    toolCallId: z.string(),
    toolName: z.string(),
    arguments: z.record(z.string(), z.unknown()),
  })
  .passthrough();
export const OmpRpcHostToolCancelRequestSchema = z
  .object({
    type: z.literal("host_tool_cancel"),
    id: z.string(),
    targetId: z.string(),
  })
  .passthrough();
export const OmpRpcHostToolUpdateSchema = z
  .object({
    type: z.literal("host_tool_update"),
    id: z.string(),
    partialResult: OmpAgentToolResultSchema,
  })
  .passthrough();
export const OmpRpcHostToolResultSchema = z
  .object({
    type: z.literal("host_tool_result"),
    id: z.string(),
    result: OmpAgentToolResultSchema,
    isError: z.boolean().optional(),
  })
  .passthrough();

export const OmpSubagentSubscriptionLevelSchema = z.enum(["off", "progress", "events"]);
// `set_event_filter` is newer than the rest of the RPC surface; older runtimes reject the
// command, and runtimes that predate `messageUpdates` echo no mode after accepting it.
export const OmpEventFilterSchema = z.object({
  events: z.array(z.string()).nullable(),
  messageUpdates: z.enum(["full", "delta"]).optional(),
});
export const OmpEventFilterResultSchema = z
  .object({
    events: z.array(z.string()).nullable().optional(),
    messageUpdates: z.enum(["full", "delta"]).optional(),
  })
  .passthrough();
export const OmpSubagentStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "aborted",
]);

export const OmpSubagentLifecyclePayloadSchema = z
  .object({
    id: z.string(),
    agent: z.string(),
    agentSource: z.string().optional(),
    description: z.string().optional(),
    status: z.enum(["started", "completed", "failed", "aborted"]),
    sessionFile: z.string().optional(),
    parentToolCallId: z.string().optional(),
    index: z.number().int().nonnegative(),
    detached: z.boolean().optional(),
  })
  .passthrough();
export const OmpSubagentProgressSchema = z
  .object({
    id: z.string(),
    status: OmpSubagentStatusSchema,
    description: z.string().optional(),
    currentTool: z.unknown().optional(),
    recentTools: z.array(z.unknown()).optional(),
    recentOutput: z.array(z.unknown()).optional(),
    resolvedModel: z.string().optional(),
  })
  .passthrough();
export const OmpSubagentProgressPayloadSchema = z
  .object({
    index: z.number().int().nonnegative(),
    agent: z.string(),
    agentSource: z.string().optional(),
    task: z.string(),
    parentToolCallId: z.string().optional(),
    assignment: z.string().optional(),
    progress: OmpSubagentProgressSchema,
    sessionFile: z.string().optional(),
    detached: z.boolean().optional(),
  })
  .passthrough();

const OmpContentIndexField = { contentIndex: z.number().optional() };

export const OmpAssistantMessageEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("text_delta"),
      ...OmpContentIndexField,
      delta: z.string().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("thinking_delta"),
      ...OmpContentIndexField,
      delta: z.string().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("toolcall_delta"),
      ...OmpContentIndexField,
      delta: z.string().optional(),
    })
    .passthrough(),
  z.object({ type: z.literal("start") }).passthrough(),
  z.object({ type: z.literal("text_start"), ...OmpContentIndexField }).passthrough(),
  z.object({ type: z.literal("text_end"), ...OmpContentIndexField }).passthrough(),
  z.object({ type: z.literal("thinking_start"), ...OmpContentIndexField }).passthrough(),
  z.object({ type: z.literal("thinking_end"), ...OmpContentIndexField }).passthrough(),
  z.object({ type: z.literal("toolcall_start"), ...OmpContentIndexField }).passthrough(),
  z.object({ type: z.literal("toolcall_end"), ...OmpContentIndexField }).passthrough(),
  z.object({ type: z.literal("done") }).passthrough(),
  z.object({ type: z.literal("error") }).passthrough(),
]);

// `set_event_filter` with `messageUpdates: "delta"` projects `message` down to its role
// (plus `responseId` on runtimes that keep it) and moves the identity to `messageId`.
// Accept both shapes here: only the role and identity are read from a message_update.
const OmpMessageUpdateMessageSchema = z
  .object({ role: z.string(), responseId: z.string().optional() })
  .passthrough();

export const OmpAgentSessionEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("agent_start") }).passthrough(),
  z.object({ type: z.literal("turn_start") }).passthrough(),
  z.object({ type: z.literal("message_start"), message: OmpAgentMessageSchema }).passthrough(),
  z.object({ type: z.literal("message_end"), message: OmpAgentMessageSchema }).passthrough(),
  z
    .object({
      type: z.literal("message_update"),
      messageId: z.string().optional(),
      message: OmpMessageUpdateMessageSchema.optional(),
      assistantMessageEvent: OmpAssistantMessageEventSchema,
    })
    .passthrough(),
  z
    .object({
      type: z.literal("tool_execution_start"),
      toolCallId: z.string(),
      toolName: z.string(),
      args: z.unknown(),
      intent: z.string().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("tool_execution_update"),
      toolCallId: z.string(),
      toolName: z.string(),
      args: z.unknown().optional(),
      partialResult: z.unknown(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("tool_execution_end"),
      toolCallId: z.string(),
      toolName: z.string(),
      result: z.unknown(),
      isError: z.boolean().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("compaction_start"),
      reason: z.string().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("compaction_end"),
      reason: z.string().optional(),
      errorMessage: z.string().optional(),
      aborted: z.boolean().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("agent_end"),
      messages: z.array(OmpAgentMessageSchema).optional(),
      // OMP marks an end that still has a queued continuation or async delivery
      // as non-terminal. The final end is the one that owns the idle wait.
      isTerminal: z.boolean().optional(),
      // Set on a non-terminal end whose run only async work (background jobs, subagents) can resume.
      awaitingAsyncWork: z.boolean().optional(),
    })
    .passthrough(),
]);

export const OmpTodoItemSchema = z
  .object({
    content: z.string(),
    status: z.enum(["pending", "in_progress", "completed", "abandoned", "blocked"]),
    blocker: z.string().optional(),
  })
  .passthrough();
export const OmpTodoPhaseSchema = z
  .object({ name: z.string(), tasks: z.array(OmpTodoItemSchema) })
  .passthrough();
export const OmpTodoReminderEventSchema = z
  .object({ type: z.literal("todo_reminder"), todos: z.array(OmpTodoItemSchema) })
  .passthrough();
export const OmpNoticeEventSchema = z
  .object({
    type: z.literal("notice"),
    level: z.enum(["info", "warning", "error"]),
    message: z.string(),
    source: z.string().optional(),
  })
  .passthrough();
export const OmpGoalSchema = z
  .object({
    id: z.string().optional(),
    objective: z.string().optional(),
    status: z.string().optional(),
    tokenBudget: z.number().optional(),
    tokensUsed: z.number().optional(),
    timeUsedSeconds: z.number().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .passthrough();
export const OmpGoalModeStateSchema = z
  .object({
    enabled: z.boolean().optional(),
    mode: z.string().optional(),
    reason: z.string().optional(),
    goal: OmpGoalSchema.optional(),
  })
  .passthrough();
export const OmpGoalUpdatedEventSchema = z
  .object({
    type: z.literal("goal_updated"),
    goal: OmpGoalSchema.nullable().optional(),
    state: OmpGoalModeStateSchema.optional(),
  })
  .passthrough();
export const OmpAutoRetryStartEventSchema = z
  .object({
    type: z.literal("auto_retry_start"),
    attempt: z.number().int().nonnegative(),
    maxAttempts: z.number().int().positive(),
    delayMs: z.number().int().nonnegative(),
    errorMessage: z.string(),
    errorId: z.number().int().optional(),
  })
  .passthrough();
export const OmpAutoRetryEndEventSchema = z
  .object({
    type: z.literal("auto_retry_end"),
    success: z.boolean(),
    attempt: z.number().int().nonnegative(),
    finalError: z.string().optional(),
    recoveredErrors: z.unknown().optional(),
  })
  .passthrough();
export const OmpRetryFallbackAppliedEventSchema = z
  .object({
    type: z.literal("retry_fallback_applied"),
    from: z.string(),
    to: z.string(),
    role: z.string(),
  })
  .passthrough();
export const OmpRetryFallbackSucceededEventSchema = z
  .object({ type: z.literal("retry_fallback_succeeded"), model: z.string(), role: z.string() })
  .passthrough();
export const OmpAutoCompactionStartEventSchema = z
  .object({ type: z.literal("auto_compaction_start"), reason: z.string(), action: z.string() })
  .passthrough();
export const OmpAutoCompactionEndEventSchema = z
  .object({
    type: z.literal("auto_compaction_end"),
    action: z.string().optional(),
    result: z.unknown().optional(),
    aborted: z.boolean(),
    willRetry: z.boolean(),
    errorMessage: z.string().optional(),
    skipped: z.boolean().optional(),
  })
  .passthrough();
export const OmpAvailableCommandSchema = z
  .object({
    name: z.string(),
    description: z.string().optional(),
    source: z.string().optional(),
    input: z.object({ hint: z.string().optional() }).passthrough().nullable().optional(),
  })
  .passthrough();
export const OmpAvailableCommandsUpdateEventSchema = z
  .object({
    type: z.literal("available_commands_update"),
    commands: z.array(OmpAvailableCommandSchema),
  })
  .passthrough();

const OmpExtensionUiRequestSchema = z
  .object({
    type: z.literal("extension_ui_request"),
    id: z.string(),
    method: z.string(),
    title: z.string().optional(),
    message: z.string().optional(),
    options: z.array(z.string()).optional(),
    optionDetails: z.unknown().optional(),
    statusKey: z.string().optional(),
    statusText: z.string().optional(),
    placeholder: z.string().optional(),
    url: z.string().optional(),
    launchUrl: z.string().optional(),
    instructions: z.string().optional(),
    /** OMP 19.1+ `form`: the whole HTML form of one `ask` call. */
    html: z.string().optional(),
    /** `cancel`: the request OMP settled itself (abort or timeout). */
    targetId: z.string().optional(),
  })
  .passthrough();

/** Submitted value of one form control: text, or the checked values of a group. */
export type OmpFormValue = string | string[];
export type OmpFormData = Record<string, OmpFormValue>;

export interface OmpExtensionUiResponse {
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
  data?: OmpFormData;
}

const OmpSubagentLifecycleEventSchema = z
  .object({ type: z.literal("subagent_lifecycle"), payload: OmpSubagentLifecyclePayloadSchema })
  .passthrough();
const OmpSubagentProgressEventSchema = z
  .object({ type: z.literal("subagent_progress"), payload: OmpSubagentProgressPayloadSchema })
  .passthrough();
export const OmpSubagentEventPayloadSchema = z
  .object({ id: z.string(), event: OmpAgentSessionEventSchema })
  .passthrough();
const OmpSubagentEventSchema = z
  .object({
    type: z.literal("subagent_event"),
    payload: OmpSubagentEventPayloadSchema,
  })
  .passthrough();

export const OmpRuntimeEventSchema = z.discriminatedUnion("type", [
  ...OmpAgentSessionEventSchema.options,
  OmpExtensionUiRequestSchema,
  z.object({ type: z.literal("command_output"), text: z.string().optional() }).passthrough(),
  z
    .object({
      type: z.literal("prompt_result"),
      id: z.string().optional(),
      agentInvoked: z.boolean().optional(),
      status: z.string().optional(),
      error: z.object({ message: z.string() }).passthrough().optional(),
    })
    .passthrough(),
  z
    .object({
      type: z.literal("process_exit"),
      error: z.string(),
      stopTimedOut: z.boolean().optional(),
    })
    .passthrough(),
  OmpSubagentLifecycleEventSchema,
  OmpSubagentProgressEventSchema,
  OmpSubagentEventSchema,
  OmpTodoReminderEventSchema,
  OmpNoticeEventSchema,
  OmpGoalUpdatedEventSchema,
  OmpAutoRetryStartEventSchema,
  OmpAutoRetryEndEventSchema,
  OmpRetryFallbackAppliedEventSchema,
  OmpRetryFallbackSucceededEventSchema,
  OmpAutoCompactionStartEventSchema,
  OmpAutoCompactionEndEventSchema,
  OmpAvailableCommandsUpdateEventSchema,
  OmpRpcHostToolCallRequestSchema,
  OmpRpcHostToolCancelRequestSchema,
  OmpRpcHostToolUpdateSchema,
  z.object({ type: z.literal("model_changed") }).passthrough(),
  z
    .object({
      type: z.literal("thinking_level_changed"),
      thinkingLevel: z.string().optional(),
      // The user's selector ("auto") when it differs from the level OMP runs.
      configured: z.string().optional(),
    })
    .passthrough(),
]);

const OmpCommandBase = { id: z.string().optional() };
export const OmpRpcCommandSchema = z.discriminatedUnion("type", [
  z.object({
    ...OmpCommandBase,
    type: z.literal("prompt"),
    message: z.string(),
    images: z.array(OmpImageContentSchema).optional(),
    streamingBehavior: z.enum(["steer", "followUp"]).optional(),
  }),
  z.object({
    ...OmpCommandBase,
    type: z.literal("compact"),
    customInstructions: z.string().optional(),
  }),
  z.object({ ...OmpCommandBase, type: z.literal("set_auto_compaction"), enabled: z.boolean() }),
  z.object({ ...OmpCommandBase, type: z.literal("abort") }),
  z.object({ ...OmpCommandBase, type: z.literal("get_state") }),
  z.object({
    ...OmpCommandBase,
    type: z.literal("steer"),
    message: z.string(),
    images: z.array(OmpImageContentSchema).optional(),
  }),
  z.object({ ...OmpCommandBase, type: z.literal("set_fast_mode"), enabled: z.boolean() }),
  z.object({ ...OmpCommandBase, type: z.literal("get_messages") }),
  z.object({ ...OmpCommandBase, type: z.literal("get_available_models") }),
  z.object({
    ...OmpCommandBase,
    type: z.literal("set_model"),
    provider: z.string(),
    modelId: z.string(),
  }),
  z.object({
    ...OmpCommandBase,
    type: z.literal("set_thinking_level"),
    level: OmpThinkingLevelSchema,
  }),
  z.object({ ...OmpCommandBase, type: z.literal("get_session_stats") }),
  z.object({ ...OmpCommandBase, type: z.literal("get_available_commands") }),
  z.object({
    ...OmpCommandBase,
    type: z.literal("set_subagent_subscription"),
    level: OmpSubagentSubscriptionLevelSchema,
  }),
  z.object({
    ...OmpCommandBase,
    type: z.literal("set_event_filter"),
    events: z.array(z.string()).nullable(),
    messageUpdates: z.enum(["full", "delta"]).optional(),
  }),
  z.object({
    ...OmpCommandBase,
    type: z.literal("set_host_tools"),
    tools: z.array(OmpRpcHostToolDefinitionSchema),
  }),
  z.object({ ...OmpCommandBase, type: z.literal("branch"), entryId: z.string() }),
  z.object({ ...OmpCommandBase, type: z.literal("get_branch_messages") }),
  z.object({
    ...OmpCommandBase,
    type: z.literal("handoff"),
    customInstructions: z.string().optional(),
  }),
]);

export const OmpPromptAckSchema = z
  .object({ agentInvoked: z.boolean().optional() })
  .passthrough()
  .optional();
export const OmpMessagesResultSchema = z
  .object({ messages: z.array(OmpAgentMessageSchema).optional() })
  .passthrough();
export const OmpModelsResultSchema = z
  .object({ models: z.array(OmpModelSchema).optional() })
  .passthrough();
export const OmpCommandsResultSchema = z
  .object({ commands: z.array(OmpRpcSlashCommandSchema).optional() })
  .passthrough();
export const OmpHostToolsResultSchema = z
  .object({ toolNames: z.array(z.string()).optional() })
  .passthrough();
export const OmpBranchResultSchema = z
  .object({ text: z.string().optional(), cancelled: z.boolean().optional() })
  .passthrough();
export const OmpBranchMessagesResultSchema = z
  .object({
    messages: z.array(z.object({ entryId: z.string(), text: z.string() }).passthrough()).optional(),
  })
  .passthrough();

export type OmpThinkingLevel = z.infer<typeof OmpThinkingLevelSchema>;
export type OmpImageContent = z.infer<typeof OmpImageContentSchema>;
export type OmpTextContent = z.infer<typeof OmpTextContentSchema>;
export type OmpThinkingContent = z.infer<typeof OmpThinkingContentSchema>;
export type OmpToolCallContent = z.infer<typeof OmpToolCallContentSchema>;
export type OmpAssistantContent = z.infer<typeof OmpAssistantContentSchema>;
export type OmpAgentMessage = z.infer<typeof OmpAgentMessageSchema>;
export type OmpModel = z.infer<typeof OmpModelSchema>;
export type OmpModelThinking = z.infer<typeof OmpModelThinkingSchema>;
export type OmpSessionState = z.infer<typeof OmpSessionStateSchema>;
export type OmpSessionStats = z.infer<typeof OmpSessionStatsSchema>;
export type OmpRpcSlashCommand = z.infer<typeof OmpRpcSlashCommandSchema>;
export type OmpAgentToolResult = z.infer<typeof OmpAgentToolResultSchema>;
export type OmpRpcHostToolDefinition = z.infer<typeof OmpRpcHostToolDefinitionSchema>;
export type OmpRpcHostToolCallRequest = z.infer<typeof OmpRpcHostToolCallRequestSchema>;
export type OmpRpcHostToolUpdate = z.infer<typeof OmpRpcHostToolUpdateSchema>;
export type OmpRpcHostToolResult = z.infer<typeof OmpRpcHostToolResultSchema>;
export type OmpSubagentSubscriptionLevel = z.infer<typeof OmpSubagentSubscriptionLevelSchema>;
export type OmpEventFilter = z.infer<typeof OmpEventFilterSchema>;
export type OmpEventFilterResult = z.infer<typeof OmpEventFilterResultSchema>;
export type OmpSubagentStatus = z.infer<typeof OmpSubagentStatusSchema>;
export type OmpSubagentLifecyclePayload = z.infer<typeof OmpSubagentLifecyclePayloadSchema>;
export type OmpSubagentProgressPayload = z.infer<typeof OmpSubagentProgressPayloadSchema>;
export type OmpSubagentEventPayload = z.infer<typeof OmpSubagentEventPayloadSchema>;
export type OmpAssistantMessageEvent = z.infer<typeof OmpAssistantMessageEventSchema>;
export type OmpAgentSessionEvent = z.infer<typeof OmpAgentSessionEventSchema>;
export type OmpRuntimeEvent = z.infer<typeof OmpRuntimeEventSchema>;

/**
 * COMPAT(ompLatePromptRejection): added in v0.11.0, remove after 2027-04-05 once the
 * minimum supported OMP version emits prompt_result errors.
 * OMP 18.3 reports a prompt it rejects after acknowledging it, such as one whose model has
 * no API key, only as a second failed `response` frame for the prompt id. Later releases
 * report the same outcome as a `prompt_result` with `status: "error"`.
 */
export const OmpLatePromptRejectionSchema = z.object({
  type: z.literal("response"),
  command: z.literal("prompt"),
  id: z.string(),
  success: z.literal(false),
  error: z.string(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function isOptionalNullableFiniteNumber(value: unknown): boolean {
  return value === undefined || value === null || isFiniteNumber(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isOptionalSafeInt(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value));
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") {
      return false;
    }
  }
  return true;
}

function isOmpUserContent(content: unknown): boolean {
  if (typeof content === "string") {
    return true;
  }
  if (!Array.isArray(content)) {
    return false;
  }
  for (let i = 0; i < content.length; i++) {
    const item = content[i];
    if (!isRecord(item)) {
      return false;
    }
    if (item.type === "text") {
      if (typeof item.text !== "string") {
        return false;
      }
    } else if (item.type === "image") {
      if (typeof item.data !== "string" || typeof item.mimeType !== "string") {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function isOmpAssistantContent(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.type) {
    case "text":
      return typeof value.text === "string";
    case "thinking":
      return typeof value.thinking === "string";
    case "toolCall":
      return (
        typeof value.id === "string" &&
        typeof value.name === "string" &&
        isOptionalString(value.intent)
      );
    default:
      return false;
  }
}

function isOmpAssistantMessage(value: Record<string, unknown>): boolean {
  const content = value.content;
  if (!Array.isArray(content)) {
    return false;
  }
  for (let i = 0; i < content.length; i++) {
    if (!isOmpAssistantContent(content[i])) {
      return false;
    }
  }
  return (
    isOptionalString(value.provider) &&
    isOptionalString(value.model) &&
    isOptionalString(value.responseId) &&
    isOptionalString(value.responseModel) &&
    isOptionalNullableString(value.errorMessage) &&
    isOptionalString(value.stopReason)
  );
}

function isOmpBashExecutionMessage(value: Record<string, unknown>): boolean {
  return (
    typeof value.command === "string" &&
    isOptionalString(value.output) &&
    isOptionalNullableFiniteNumber(value.exitCode) &&
    isOptionalBoolean(value.cancelled) &&
    isFiniteNumber(value.timestamp)
  );
}

function isOmpAgentMessage(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.role) {
    case "user":
    case "developer":
    case "custom":
      return isOmpUserContent(value.content);
    case "assistant":
      return isOmpAssistantMessage(value);
    case "toolResult":
      return (
        typeof value.toolCallId === "string" &&
        typeof value.toolName === "string" &&
        isOptionalBoolean(value.isError)
      );
    case "bashExecution":
      return isOmpBashExecutionMessage(value);
    case "pythonExecution":
    case "hookMessage":
    case "branchSummary":
    case "compactionSummary":
    case "fileMention":
      return true;
    default:
      return false;
  }
}

function isOmpAssistantMessageEvent(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.type) {
    case "text_delta":
    case "thinking_delta":
    case "toolcall_delta":
      return isOptionalFiniteNumber(value.contentIndex) && isOptionalString(value.delta);
    case "text_start":
    case "text_end":
    case "thinking_start":
    case "thinking_end":
    case "toolcall_start":
    case "toolcall_end":
      return isOptionalFiniteNumber(value.contentIndex);
    case "start":
    case "done":
    case "error":
      return true;
    default:
      return false;
  }
}

function isOmpMessageUpdateMessage(value: unknown): boolean {
  return isRecord(value) && typeof value.role === "string" && isOptionalString(value.responseId);
}

function isOmpMessageUpdateBody(value: Record<string, unknown>): boolean {
  return (
    isOmpAssistantMessageEvent(value.assistantMessageEvent) &&
    (value.message === undefined || isOmpMessageUpdateMessage(value.message))
  );
}

function isOmpToolExecutionStartBody(value: Record<string, unknown>): boolean {
  return (
    typeof value.toolCallId === "string" &&
    typeof value.toolName === "string" &&
    isOptionalString(value.intent)
  );
}

function isOmpToolExecutionUpdateBody(value: Record<string, unknown>): boolean {
  return typeof value.toolCallId === "string" && typeof value.toolName === "string";
}

function isOmpToolExecutionEndBody(value: Record<string, unknown>): boolean {
  return (
    typeof value.toolCallId === "string" &&
    typeof value.toolName === "string" &&
    isOptionalBoolean(value.isError)
  );
}

function isOmpCompactionEndBody(value: Record<string, unknown>): boolean {
  return (
    isOptionalString(value.reason) &&
    isOptionalString(value.errorMessage) &&
    isOptionalBoolean(value.aborted)
  );
}

function isOmpAgentEndBody(value: Record<string, unknown>): boolean {
  const messages = value.messages;
  if (messages !== undefined) {
    if (!Array.isArray(messages)) {
      return false;
    }
    for (let i = 0; i < messages.length; i++) {
      if (!isOmpAgentMessage(messages[i])) {
        return false;
      }
    }
  }
  return isOptionalBoolean(value.isTerminal) && isOptionalBoolean(value.awaitingAsyncWork);
}

function isOmpAgentSessionEventRecord(value: Record<string, unknown>): boolean {
  switch (value.type) {
    case "message_update":
      return isOmpMessageUpdateBody(value);
    case "tool_execution_update":
      return isOmpToolExecutionUpdateBody(value);
    case "tool_execution_start":
      return isOmpToolExecutionStartBody(value);
    case "tool_execution_end":
      return isOmpToolExecutionEndBody(value);
    case "message_start":
    case "message_end":
      return isOmpAgentMessage(value.message);
    case "agent_start":
    case "turn_start":
      return true;
    case "compaction_start":
      return isOptionalString(value.reason);
    case "compaction_end":
      return isOmpCompactionEndBody(value);
    case "agent_end":
      return isOmpAgentEndBody(value);
    default:
      return false;
  }
}

function isOmpAgentToolResult(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const content = value.content;
  if (!Array.isArray(content) || !isOptionalBoolean(value.isError)) {
    return false;
  }
  for (let i = 0; i < content.length; i++) {
    const item = content[i];
    if (!isRecord(item) || typeof item.type !== "string" || !isOptionalString(item.text)) {
      return false;
    }
  }
  return true;
}

function isOmpGoal(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isOptionalString(value.id) &&
    isOptionalString(value.objective) &&
    isOptionalString(value.status) &&
    isOptionalFiniteNumber(value.tokenBudget) &&
    isOptionalFiniteNumber(value.tokensUsed) &&
    isOptionalFiniteNumber(value.timeUsedSeconds) &&
    isOptionalString(value.createdAt) &&
    isOptionalString(value.updatedAt)
  );
}

function isOmpGoalModeState(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isOptionalBoolean(value.enabled) &&
    isOptionalString(value.mode) &&
    isOptionalString(value.reason) &&
    (value.goal === undefined || isOmpGoal(value.goal))
  );
}

export function isOmpNoticeEvent(value: Record<string, unknown>): value is OmpNoticeEvent {
  return (
    value.type === "notice" &&
    (value.level === "info" || value.level === "warning" || value.level === "error") &&
    typeof value.message === "string" &&
    isOptionalString(value.source)
  );
}

export function isOmpGoalUpdatedEvent(
  value: Record<string, unknown>,
): value is OmpGoalUpdatedEvent {
  return (
    value.type === "goal_updated" &&
    (value.goal === undefined || value.goal === null || isOmpGoal(value.goal)) &&
    (value.state === undefined || isOmpGoalModeState(value.state))
  );
}

export function isOmpAutoRetryStartEvent(
  value: Record<string, unknown>,
): value is OmpAutoRetryStartEvent {
  return (
    value.type === "auto_retry_start" &&
    isNonNegativeSafeInt(value.attempt) &&
    isPositiveSafeInt(value.maxAttempts) &&
    isNonNegativeSafeInt(value.delayMs) &&
    typeof value.errorMessage === "string" &&
    isOptionalSafeInt(value.errorId)
  );
}

export function isOmpAutoRetryEndEvent(
  value: Record<string, unknown>,
): value is OmpAutoRetryEndEvent {
  return (
    value.type === "auto_retry_end" &&
    typeof value.success === "boolean" &&
    isNonNegativeSafeInt(value.attempt) &&
    isOptionalString(value.finalError)
  );
}

export function isOmpRetryFallbackAppliedEvent(
  value: Record<string, unknown>,
): value is OmpRetryFallbackAppliedEvent {
  return (
    value.type === "retry_fallback_applied" &&
    typeof value.from === "string" &&
    typeof value.to === "string" &&
    typeof value.role === "string"
  );
}

export function isOmpRetryFallbackSucceededEvent(
  value: Record<string, unknown>,
): value is OmpRetryFallbackSucceededEvent {
  return (
    value.type === "retry_fallback_succeeded" &&
    typeof value.model === "string" &&
    typeof value.role === "string"
  );
}

export function isOmpAutoCompactionStartEvent(
  value: Record<string, unknown>,
): value is OmpAutoCompactionStartEvent {
  return (
    value.type === "auto_compaction_start" &&
    typeof value.reason === "string" &&
    typeof value.action === "string"
  );
}

export function isOmpAutoCompactionEndEvent(
  value: Record<string, unknown>,
): value is OmpAutoCompactionEndEvent {
  return (
    value.type === "auto_compaction_end" &&
    isOptionalString(value.action) &&
    typeof value.aborted === "boolean" &&
    typeof value.willRetry === "boolean" &&
    isOptionalString(value.errorMessage) &&
    isOptionalBoolean(value.skipped)
  );
}

function isOmpSubagentLifecyclePayload(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.agent === "string" &&
    isOptionalString(value.agentSource) &&
    isOptionalString(value.description) &&
    (value.status === "started" ||
      value.status === "completed" ||
      value.status === "failed" ||
      value.status === "aborted") &&
    isOptionalString(value.sessionFile) &&
    isOptionalString(value.parentToolCallId) &&
    isNonNegativeSafeInt(value.index) &&
    isOptionalBoolean(value.detached)
  );
}

function isOmpSubagentProgress(progress: unknown): boolean {
  if (!isRecord(progress)) {
    return false;
  }
  return (
    typeof progress.id === "string" &&
    (progress.status === "pending" ||
      progress.status === "running" ||
      progress.status === "completed" ||
      progress.status === "failed" ||
      progress.status === "aborted") &&
    isOptionalString(progress.description) &&
    (progress.recentTools === undefined || Array.isArray(progress.recentTools)) &&
    (progress.recentOutput === undefined || Array.isArray(progress.recentOutput)) &&
    isOptionalString(progress.resolvedModel)
  );
}

function isOmpSubagentProgressPayload(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return (
    isNonNegativeSafeInt(value.index) &&
    typeof value.agent === "string" &&
    isOptionalString(value.agentSource) &&
    typeof value.task === "string" &&
    isOptionalString(value.parentToolCallId) &&
    isOptionalString(value.assignment) &&
    isOmpSubagentProgress(value.progress) &&
    isOptionalString(value.sessionFile) &&
    isOptionalBoolean(value.detached)
  );
}

function isOmpTodoReminderItems(value: unknown): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (
      !isRecord(item) ||
      typeof item.content !== "string" ||
      (item.status !== "pending" &&
        item.status !== "in_progress" &&
        item.status !== "completed" &&
        item.status !== "abandoned" &&
        item.status !== "blocked") ||
      !isOptionalString(item.blocker)
    ) {
      return false;
    }
  }
  return true;
}

function isOmpAvailableCommands(value: unknown): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const cmd = value[i];
    if (
      !isRecord(cmd) ||
      typeof cmd.name !== "string" ||
      !isOptionalString(cmd.description) ||
      !isOptionalString(cmd.source)
    ) {
      return false;
    }
    const input = cmd.input;
    if (
      input !== undefined &&
      input !== null &&
      (!isRecord(input) || !isOptionalString(input.hint))
    ) {
      return false;
    }
  }
  return true;
}

function isOmpExtensionUiRequestBody(message: Record<string, unknown>): boolean {
  return (
    typeof message.id === "string" &&
    typeof message.method === "string" &&
    isOptionalString(message.title) &&
    isOptionalString(message.message) &&
    (message.options === undefined || isStringArray(message.options)) &&
    isOptionalString(message.statusKey) &&
    isOptionalString(message.statusText) &&
    isOptionalString(message.placeholder) &&
    isOptionalString(message.url) &&
    isOptionalString(message.launchUrl) &&
    isOptionalString(message.instructions) &&
    isOptionalString(message.html) &&
    isOptionalString(message.targetId)
  );
}

function isOmpPromptResultBody(message: Record<string, unknown>): boolean {
  return (
    isOptionalString(message.id) &&
    isOptionalBoolean(message.agentInvoked) &&
    isOptionalString(message.status) &&
    (message.error === undefined ||
      (isRecord(message.error) && typeof message.error.message === "string"))
  );
}

function isOmpSubagentEventBody(message: Record<string, unknown>): boolean {
  return (
    isRecord(message.payload) &&
    typeof message.payload.id === "string" &&
    isRecord(message.payload.event) &&
    isOmpAgentSessionEventRecord(message.payload.event)
  );
}

function isOmpHostToolCallBody(message: Record<string, unknown>): boolean {
  return (
    typeof message.id === "string" &&
    typeof message.toolCallId === "string" &&
    typeof message.toolName === "string" &&
    isRecord(message.arguments)
  );
}

type OmpEventRecordValidator = (message: Record<string, unknown>) => boolean;

const OMP_SECONDARY_EVENT_VALIDATORS = new Map<string, OmpEventRecordValidator>([
  ["compaction_start", (m) => isOptionalString(m.reason)],
  ["compaction_end", isOmpCompactionEndBody],
  ["extension_ui_request", isOmpExtensionUiRequestBody],
  ["command_output", (m) => isOptionalString(m.text)],
  ["prompt_result", isOmpPromptResultBody],
  ["process_exit", (m) => typeof m.error === "string" && isOptionalBoolean(m.stopTimedOut)],
  ["subagent_lifecycle", (m) => isOmpSubagentLifecyclePayload(m.payload)],
  ["subagent_progress", (m) => isOmpSubagentProgressPayload(m.payload)],
  ["subagent_event", isOmpSubagentEventBody],
  ["todo_reminder", (m) => isOmpTodoReminderItems(m.todos)],
  ["notice", isOmpNoticeEvent],
  ["goal_updated", isOmpGoalUpdatedEvent],
  ["auto_retry_start", isOmpAutoRetryStartEvent],
  ["auto_retry_end", isOmpAutoRetryEndEvent],
  ["retry_fallback_applied", isOmpRetryFallbackAppliedEvent],
  ["retry_fallback_succeeded", isOmpRetryFallbackSucceededEvent],
  ["auto_compaction_start", isOmpAutoCompactionStartEvent],
  ["auto_compaction_end", isOmpAutoCompactionEndEvent],
  ["available_commands_update", (m) => isOmpAvailableCommands(m.commands)],
  ["host_tool_call", isOmpHostToolCallBody],
  ["host_tool_cancel", (m) => typeof m.id === "string" && typeof m.targetId === "string"],
  ["host_tool_update", (m) => typeof m.id === "string" && isOmpAgentToolResult(m.partialResult)],
  ["model_changed", () => true],
  [
    "thinking_level_changed",
    (m) => isOptionalString(m.thinkingLevel) && isOptionalString(m.configured),
  ],
]);

function parseLatePromptRejection(message: Record<string, unknown>): OmpRuntimeEvent | null {
  if (
    message.success === false &&
    message.command === "prompt" &&
    typeof message.id === "string" &&
    typeof message.error === "string"
  ) {
    return {
      type: "prompt_result",
      id: message.id,
      agentInvoked: false,
      status: "error",
      error: { message: message.error },
    };
  }
  return null;
}

export function parseOmpRuntimeEvent(message: unknown): OmpRuntimeEvent | null {
  if (!isRecord(message)) {
    return null;
  }
  const type = message.type;
  if (typeof type !== "string") {
    return null;
  }
  if (type === "response") {
    return message.success === false ? parseLatePromptRejection(message) : null;
  }

  let valid: boolean;
  switch (type) {
    case "message_update":
      valid = isOmpMessageUpdateBody(message);
      break;
    case "tool_execution_update":
      valid = isOmpToolExecutionUpdateBody(message);
      break;
    case "tool_execution_start":
      valid = isOmpToolExecutionStartBody(message);
      break;
    case "tool_execution_end":
      valid = isOmpToolExecutionEndBody(message);
      break;
    case "message_start":
    case "message_end":
      valid = isOmpAgentMessage(message.message);
      break;
    case "agent_start":
    case "turn_start":
      valid = true;
      break;
    case "agent_end":
      valid = isOmpAgentEndBody(message);
      break;
    default: {
      const validator = OMP_SECONDARY_EVENT_VALIDATORS.get(type);
      valid = validator !== undefined && validator(message);
      break;
    }
  }

  return valid ? (message as OmpRuntimeEvent) : null;
}
export type OmpTodoItem = z.infer<typeof OmpTodoItemSchema>;
export type OmpTodoPhase = z.infer<typeof OmpTodoPhaseSchema>;
export type OmpTodoReminderEvent = z.infer<typeof OmpTodoReminderEventSchema>;
export type OmpNoticeEvent = z.infer<typeof OmpNoticeEventSchema>;
export type OmpGoal = z.infer<typeof OmpGoalSchema>;
export type OmpGoalUpdatedEvent = z.infer<typeof OmpGoalUpdatedEventSchema>;
export type OmpAutoRetryStartEvent = z.infer<typeof OmpAutoRetryStartEventSchema>;
export type OmpAutoRetryEndEvent = z.infer<typeof OmpAutoRetryEndEventSchema>;
export type OmpRetryFallbackAppliedEvent = z.infer<typeof OmpRetryFallbackAppliedEventSchema>;
export type OmpRetryFallbackSucceededEvent = z.infer<typeof OmpRetryFallbackSucceededEventSchema>;
export type OmpAutoCompactionStartEvent = z.infer<typeof OmpAutoCompactionStartEventSchema>;
export type OmpAutoCompactionEndEvent = z.infer<typeof OmpAutoCompactionEndEventSchema>;
export type OmpAvailableCommand = z.infer<typeof OmpAvailableCommandSchema>;
export type OmpAvailableCommandsUpdateEvent = z.infer<typeof OmpAvailableCommandsUpdateEventSchema>;
export type OmpRpcCommand = z.infer<typeof OmpRpcCommandSchema>;
export type OmpPromptAck = z.infer<typeof OmpPromptAckSchema> & { requestId?: string };

export interface OmpSubagentSnapshot {
  id: string;
  index: number;
  agent: string;
  description?: string;
  status: OmpSubagentStatus;
  task?: string;
  assignment?: string;
  sessionFile?: string;
  parentToolCallId?: string;
  lastUpdate?: number;
}

export interface OmpSubagentMessagesResult {
  sessionFile: string;
  fromByte: number;
  nextByte: number;
  reset: boolean;
  messages: OmpAgentMessage[];
}

export interface OmpSubagentMessagesSelector {
  subagentId?: string;
  sessionFile?: string;
  fromByte?: number;
}
