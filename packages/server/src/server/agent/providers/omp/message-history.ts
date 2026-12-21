import { failedToolDetail } from "../tool-call-mapper-utils.js";
import { mapCustomMessageToToolCall } from "../custom-message.js";
import type { UploadedImage } from "@getpaseo/protocol/agent-types";
import type {
  AgentStreamEvent,
  AgentTimelineItem,
  ToolCallDetail,
  ToolCallTimelineItem,
  McpToolIdentity,
} from "../../agent-sdk-types.js";
import type { OmpAgentMessage, OmpImageContent, OmpTextContent } from "./rpc-types.js";
import {
  ompCustomMessageId,
  ompSkillPromptUserText,
  shouldDisplayOmpCustomMessage,
} from "./custom-message.js";
import {
  mapToolDetail,
  parseToolArgs,
  parseToolResult,
  formatBridgedToolName,
  resolveToolCallName,
  toolFailureMessage,
  isOmpToolFailure,
  withOmpToolIntent,
  type OmpToolResult,
  type OmpTrackedToolCall,
} from "./tool-call-detail.js";
import {
  readOmpImageBlob,
  renderOmpToolResultImages,
  splitOmpToolResultImages,
} from "./tool-result-images.js";
import { materializeProviderImage } from "../provider-image-output.js";

export interface OmpCapturedUserMessageEntry {
  id: string;
  text: string;
}

export interface OmpHistoryMapperHooks {
  mapCustomMessage?: (
    message: Extract<OmpAgentMessage, { role: "custom" }>,
    text: string,
    provider: string,
  ) => Extract<AgentStreamEvent, { type: "timeline" }> | null;
  resolveToolCallId?: (toolCallId: string, toolCall: OmpTrackedToolCall) => string;
  mapToolDetail?: (
    toolCall: OmpTrackedToolCall,
    result: OmpToolResult,
    context: { toolCallId: string; bridgedTool?: McpToolIdentity },
  ) => ToolCallDetail | null;
}

function isTextContentBlock(block: unknown): block is OmpTextContent {
  return (
    typeof block === "object" &&
    block !== null &&
    !Array.isArray(block) &&
    Reflect.get(block, "type") === "text" &&
    typeof Reflect.get(block, "text") === "string"
  );
}

export function getUserMessageText(content: string | (OmpTextContent | OmpImageContent)[]): string {
  if (typeof content === "string") {
    return content;
  }

  const textParts: string[] = [];
  for (const block of content) {
    if (isTextContentBlock(block)) {
      textParts.push(block.text);
    }
  }
  return textParts.join("\n\n");
}

export function getUserMessageImages(
  content: string | (OmpTextContent | OmpImageContent)[],
): OmpImageContent[] {
  if (typeof content === "string") return [];
  return content.filter((block) => block?.type === "image");
}

export async function renderOmpUserMessage(
  event: {
    type: "timeline";
    provider: string;
    turnId?: string;
    item: Extract<AgentTimelineItem, { type: "user_message" }>;
  },
  rawImages: readonly OmpImageContent[],
  blobDirectory?: string,
): Promise<AgentStreamEvent[]> {
  const images: UploadedImage[] = [];
  for (const image of rawImages) {
    let data = image.data;
    if (data.startsWith("blob:")) {
      try {
        data = await readOmpImageBlob(data, blobDirectory);
      } catch {
        // A missing transcript blob must not hide the rest of the conversation.
        continue;
      }
    }
    images.push(await materializeProviderImage({ data, mimeType: image.mimeType }));
  }
  const events: AgentStreamEvent[] = [
    images.length ? { ...event, item: { ...event.item, images } } : event,
  ];
  if (images.length < rawImages.length) {
    events.push({
      ...event,
      item: {
        type: "notification",
        level: "warning",
        message: "An image attachment was omitted because its OMP file could not be read.",
      },
    });
  }
  return events;
}

export class OmpHistoryMapper {
  private readonly pendingToolCalls = new Map<string, OmpTrackedToolCall>();
  private userIndex = 0;
  private assistantIndex = 0;
  private customIndex = 0;

  constructor(
    private readonly provider: string,
    private readonly userEntries: readonly OmpCapturedUserMessageEntry[] = [],
    private readonly hooks: OmpHistoryMapperHooks = {},
    private readonly bridgedTools: ReadonlyMap<string, McpToolIdentity> = new Map(),
    private readonly blobDirectory?: string,
  ) {}

  async mapMessages(messages: readonly OmpAgentMessage[]): Promise<AgentStreamEvent[]> {
    const events: AgentStreamEvent[] = [];

    for (const message of messages) {
      switch (message.role) {
        case "user":
          events.push(...(await this.mapUserMessage(message)));
          break;
        case "custom":
          events.push(...this.mapCustomMessage(message));
          break;
        case "assistant":
          events.push(...this.mapAssistantMessage(message));
          break;
        case "toolResult": {
          events.push(...(await this.mapToolResultMessage(message)));
          break;
        }
        case "bashExecution":
          events.push(this.mapBashExecutionMessage(message));
          break;
      }
    }

    return events;
  }

  private async mapUserMessage(
    message: Extract<OmpAgentMessage, { role: "user" }>,
  ): Promise<AgentStreamEvent[]> {
    const text = getUserMessageText(message.content);
    const rawImages = getUserMessageImages(message.content);
    this.userIndex += 1;
    if (!text && rawImages.length === 0) return [];
    const userEntry = this.userEntries[this.userIndex - 1];
    return renderOmpUserMessage(
      {
        type: "timeline",
        provider: this.provider,
        item: {
          type: "user_message",
          text,
          ...(userEntry ? { messageId: userEntry.id } : {}),
        },
      },
      rawImages,
      this.blobDirectory,
    );
  }

  private mapCustomMessage(
    message: Extract<OmpAgentMessage, { role: "custom" }>,
  ): AgentStreamEvent[] {
    if (!shouldDisplayOmpCustomMessage(message)) {
      return [];
    }
    const text = getUserMessageText(message.content);
    const mappedEvent = text ? this.hooks.mapCustomMessage?.(message, text, this.provider) : null;
    if (mappedEvent) {
      return [mappedEvent];
    }
    if (!text) {
      return [];
    }
    const messageId = ompCustomMessageId(message, () => {
      this.customIndex += 1;
      return this.customIndex;
    });
    const skillPrompt = ompSkillPromptUserText(message);
    if (skillPrompt) {
      return [
        {
          type: "timeline",
          provider: this.provider,
          item: { type: "user_message", text: skillPrompt, messageId: `${messageId}-user` },
        },
      ];
    }
    return [
      {
        type: "timeline",
        provider: this.provider,
        item: mapCustomMessageToToolCall(message, text, messageId),
      },
    ];
  }

  private mapAssistantMessage(
    message: Extract<OmpAgentMessage, { role: "assistant" }>,
  ): AgentStreamEvent[] {
    const events: AgentStreamEvent[] = [];
    this.assistantIndex += 1;
    const messageId =
      message.responseId || `${this.provider}-history-assistant-${this.assistantIndex}`;
    for (const content of message.content) {
      if (content.type === "text" && content.text) {
        events.push({
          type: "timeline",
          provider: this.provider,
          item: { type: "assistant_message", text: content.text, messageId },
        });
        continue;
      }
      if (content.type === "thinking" && content.thinking) {
        events.push({
          type: "timeline",
          provider: this.provider,
          item: { type: "reasoning", text: content.thinking },
        });
        continue;
      }
      if (content.type === "toolCall") {
        const tracked = parseToolArgs(content.name, content.arguments, content.intent);
        this.pendingToolCalls.set(content.id, tracked);
        const detail = this.mapToolDetail(content.id, tracked, null);
        if (!detail) {
          continue;
        }
        events.push({
          type: "timeline",
          provider: this.provider,
          item: withOmpToolIntent(
            {
              type: "tool_call",
              callId: this.resolveToolCallId(content.id, tracked),
              ...this.toolIdentity(tracked, null),
              status: "running",
              detail,
              error: null,
            },
            tracked,
          ),
        });
      }
    }
    return events;
  }

  private async mapToolResultMessage(
    message: Extract<OmpAgentMessage, { role: "toolResult" }>,
  ): Promise<AgentStreamEvent[]> {
    const tracked =
      this.pendingToolCalls.get(message.toolCallId) ?? parseToolArgs(message.toolName, null);
    this.pendingToolCalls.delete(message.toolCallId);
    const { images, result } = splitOmpToolResultImages(
      parseToolResult({ content: message.content, details: message.details }),
    );
    const detail = this.mapToolDetail(message.toolCallId, tracked, result);
    if (!detail) return [];
    const event: AgentStreamEvent = {
      type: "timeline",
      provider: this.provider,
      item: withOmpToolIntent(
        toToolResultTimelineItem({
          callId: this.resolveToolCallId(message.toolCallId, tracked),
          ...this.toolIdentity(tracked, result),
          isError: isOmpToolFailure(tracked, result, Boolean(message.isError)),
          detail,
          errorText: toolFailureMessage(result),
        }),
        tracked,
      ),
    };
    return [
      event,
      ...(await renderOmpToolResultImages({
        images,
        provider: this.provider,
        blobDirectory: this.blobDirectory,
        toolCallId: message.toolCallId,
      })),
    ];
  }

  private mapBashExecutionMessage(
    message: Extract<OmpAgentMessage, { role: "bashExecution" }>,
  ): AgentStreamEvent {
    const detail: ToolCallDetail = {
      type: "shell",
      command: message.command,
      output: message.output,
      exitCode: message.exitCode ?? null,
    };
    return {
      type: "timeline",
      provider: this.provider,
      item: {
        type: "tool_call",
        callId: `omp-bash-${message.timestamp}`,
        name: "bash",
        status: message.cancelled ? "canceled" : "completed",
        detail,
        error: null,
      },
    };
  }

  private resolveToolCallId(toolCallId: string, toolCall: OmpTrackedToolCall): string {
    return this.hooks.resolveToolCallId?.(toolCallId, toolCall) ?? toolCallId;
  }

  private mapToolDetail(
    toolCallId: string,
    toolCall: OmpTrackedToolCall,
    result: OmpToolResult,
  ): ToolCallDetail | null {
    const hook = this.hooks.mapToolDetail;
    return hook
      ? hook(toolCall, result, {
          toolCallId,
          bridgedTool: this.bridgedTools.get(toolCall.toolName),
        })
      : mapToolDetail(toolCall, result);
  }

  private toolIdentity(
    toolCall: OmpTrackedToolCall,
    result: OmpToolResult,
  ): Pick<ToolCallTimelineItem, "name" | "mcp"> {
    const mcp = this.bridgedTools.get(toolCall.toolName);
    return mcp
      ? { name: formatBridgedToolName(mcp), mcp }
      : { name: resolveToolCallName(toolCall, result) };
  }
}

export async function* streamOmpCoreHistory(
  provider: string,
  messages: OmpAgentMessage[],
  userEntries: readonly OmpCapturedUserMessageEntry[] = [],
  hooks: OmpHistoryMapperHooks = {},
): AsyncGenerator<AgentStreamEvent> {
  const mapper = new OmpHistoryMapper(provider, userEntries, hooks);
  yield* await mapper.mapMessages(messages);
}

function toToolResultTimelineItem(input: {
  callId: string;
  name: string;
  mcp?: McpToolIdentity;
  isError: boolean;
  detail: ToolCallDetail;
  errorText: string;
}): ToolCallTimelineItem {
  if (input.isError) {
    return {
      type: "tool_call",
      callId: input.callId,
      name: input.name,
      ...(input.mcp ? { mcp: input.mcp } : {}),
      status: "failed",
      detail: failedToolDetail(input.detail, input.errorText),
      error: input.errorText,
    };
  }
  return {
    type: "tool_call",
    callId: input.callId,
    name: input.name,
    ...(input.mcp ? { mcp: input.mcp } : {}),
    status: "completed",
    detail: input.detail,
    error: null,
  };
}
