import { z } from "zod";
import {
  AgentMetricSchema,
  ToolCallTimelineItemPayloadSchema,
  UserMessageAuthorSchema,
} from "@getpaseo/protocol/messages";
import { AgentProviderSchema } from "@getpaseo/protocol/provider-manifest";
import type { PluginTimelineData } from "@getpaseo/plugin";

export const IsoDateSchema = z.iso.datetime();

export const TimelinePositionSchema = z.strictObject({
  epoch: z.string(),
  seq: z.number().int().nonnegative(),
  // COMPAT(timelineRewindOperations): absent on caches written before rows were anchored, added in
  // v0.18.0, remove after 2027-05-25. Such a cache is not restored; the chat loads its tail instead.
  anchorSeq: z.number().int().nonnegative().optional(),
});

export type StoredTimelinePosition = z.infer<typeof TimelinePositionSchema>;

export const PluginTimelineDataSchema: z.ZodType<PluginTimelineData> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(PluginTimelineDataSchema),
    z.record(z.string(), PluginTimelineDataSchema),
  ]),
);

const TimelineItemBaseShape = {
  id: z.string(),
  timelineCursor: TimelinePositionSchema.optional(),
  turnMetrics: z.array(AgentMetricSchema).optional(),
  // COMPAT(active-turn-membership): absent on caches written before turn membership.
  turnId: z.string().optional(),
  timestamp: IsoDateSchema,
};

const TodoEntrySchema = z.strictObject({
  text: z.string(),
  completed: z.boolean(),
  id: z.string().optional(),
  status: z.enum(["pending", "in_progress", "completed"]).optional(),
  activeForm: z.string().optional(),
});

const TaskActivitySchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("created"), count: z.number().int().nonnegative() }),
  z.strictObject({
    type: z.enum(["added", "started", "completed"]),
    task: z.string(),
  }),
]);

export const StoredTimelineItemSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("user_message"),
    clientMessageId: z.string().optional(),
    messageId: z.string().optional(),
    text: z.string(),
    author: UserMessageAuthorSchema.optional(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("assistant_message"),
    messageId: z.string().optional(),
    text: z.string(),
    // Reject old caches containing display fragments; refetch the complete source text.
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("thought"),
    text: z.string(),
    status: z.enum(["loading", "ready"]),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("todo_list"),
    provider: AgentProviderSchema,
    items: z.array(TodoEntrySchema),
    activity: TaskActivitySchema,
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("notification"),
    sourceType: z.enum(["error", "notification"]),
    level: z.enum(["info", "warning", "error"]),
    message: z.string(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("compaction"),
    status: z.enum(["loading", "completed"]),
    trigger: z.enum(["auto", "manual"]).optional(),
    preTokens: z.number().nonnegative().optional(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("provider_switch"),
    fromProvider: AgentProviderSchema,
    toProvider: AgentProviderSchema,
    fromModel: z.string().nullable().optional(),
    toModel: z.string().nullable().optional(),
    fromSessionId: z.string().nullable().optional(),
    toSessionId: z.string().nullable().optional(),
    context: z.strictObject({
      includedItems: z.number().int().nonnegative(),
      truncated: z.boolean(),
      charCount: z.number().int().nonnegative(),
      budgetChars: z.number().int().positive(),
      omittedReasons: z.array(z.string()).optional(),
    }),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("tool_call"),
    provider: AgentProviderSchema,
    item: ToolCallTimelineItemPayloadSchema,
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("plugin"),
    pluginId: z.string(),
    pluginItemId: z.string(),
    itemKind: z.string(),
    version: z.number().int().positive(),
    data: PluginTimelineDataSchema,
  }),
]);

export const StoredTimelineSchema = z.strictObject({
  agentId: z.string(),
  items: z.array(StoredTimelineItemSchema),
  range: z
    .strictObject({
      epoch: z.string(),
      startSeq: z.number().int().nonnegative(),
      endSeq: z.number().int().nonnegative(),
      activeSegmentStartSeq: z.number().int().nonnegative().optional(),
    })
    .nullable(),
  hasOlder: z.boolean(),
  unsettledTurn: z
    .strictObject({ turnId: z.string().nullable(), startedAt: IsoDateSchema.nullable() })
    .optional(),
});

export type StoredTimeline = z.infer<typeof StoredTimelineSchema>;
export type StoredTimelineItem = z.infer<typeof StoredTimelineItemSchema>;
export type StoredToolCall = Extract<StoredTimelineItem, { kind: "tool_call" }>["item"];
