import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type {
  PluginComposer,
  PluginComposerAttachmentsSnapshot,
  PluginComposerAttachmentSummary,
} from "@getpaseo/plugin/client";
import { retainPinnedUploadAttachmentId } from "@/attachments/gc-retention";
import type { UserComposerAttachment } from "@/attachments/types";
import type { ComposerModel, ComposerState } from "@/composer/model";
import {
  normalizeComposerAttachment,
  UserComposerAttachmentSchema,
} from "@/stores/draft-store/state";
import type { InstalledPlugin } from "../types";
import { createPluginResourceAttachment } from "../attachments/model";
import { cloneAndFreeze, ownCopy } from "../freeze";
import { clearCommandCenterFocusRestoreElement } from "@/utils/command-center-focus-restore";

function summarizeComposerAttachment(
  attachment: UserComposerAttachment,
): PluginComposerAttachmentSummary {
  switch (attachment.kind) {
    case "image":
      return {
        kind: "image",
        label: attachment.metadata.fileName?.trim() || "Image",
      };
    case "file":
      return {
        kind: "file",
        label: attachment.attachment.fileName,
      };
    case "workspace_file":
      return {
        kind: "workspace_file",
        label: attachment.path,
      };
    case "forge_issue":
    case "github_issue":
      return {
        kind: "forge_issue",
        label: `#${attachment.item.number} ${attachment.item.title}`,
      };
    case "forge_change_request":
    case "github_pr":
      return {
        kind: "forge_change_request",
        label: `#${attachment.item.number} ${attachment.item.title}`,
      };
    case "plugin_resource":
      return {
        kind: "plugin_resource",
        label: attachment.item.title,
      };
    case "agent_attachment":
      return {
        kind: "other",
        label:
          attachment.attachment.type === "uploaded_file"
            ? attachment.attachment.fileName
            : attachment.attachment.type,
      };
  }
}

function composerAttachmentIdentity(attachment: UserComposerAttachment): string | null {
  switch (attachment.kind) {
    case "image":
      return `image:${attachment.metadata.id}`;
    case "file":
      return `file:${attachment.attachment.id}`;
    case "workspace_file":
      return `workspace_file:${attachment.path}:${
        attachment.selection.kind === "line_range"
          ? `${attachment.selection.startLine}-${attachment.selection.endLine}`
          : "whole"
      }`;
    case "plugin_resource":
      return `plugin:${attachment.pluginId}:${attachment.sourceId}:${attachment.item.id}`;
    case "forge_issue":
    case "github_issue":
      return `issue:${attachment.item.url}`;
    case "forge_change_request":
    case "github_pr":
      return `pr:${attachment.item.url}`;
    case "agent_attachment":
      return null;
  }
}

function isPluginAttachment(
  attachment: UserComposerAttachment,
  pluginId: string,
  sourceId: string,
  itemId?: string,
): boolean {
  return (
    attachment.kind === "plugin_resource" &&
    attachment.pluginId === pluginId &&
    attachment.sourceId === sourceId &&
    (itemId === undefined || attachment.item.id === itemId)
  );
}

const handles = new WeakMap<InstalledPlugin, WeakMap<ComposerState, PluginComposer>>();

/**
 * What a plugin sees of a composer. Reads are `state`; every command goes to the model, so the
 * mounted composer, a panel's handle and a Command Center item all reach the same one.
 *
 * A plugin gets one handle for each state of a composer, wherever it reads it from: the item
 * mounted in the composer and `useComposers` by reference hand out the same object, and it
 * changes only when the composer does.
 */
export function toPluginComposer(input: {
  plugin: InstalledPlugin;
  model: ComposerModel;
  state: ComposerState;
}): PluginComposer {
  const { plugin, state } = input;
  let ofPlugin = handles.get(plugin);
  if (!ofPlugin) {
    ofPlugin = new WeakMap();
    handles.set(plugin, ofPlugin);
  }
  let handle = ofPlugin.get(state);
  if (!handle) {
    handle = createPluginComposer(input);
    ofPlugin.set(state, handle);
  }
  return handle;
}

function createPluginComposer(input: {
  plugin: InstalledPlugin;
  model: ComposerModel;
  state: ComposerState;
}): PluginComposer {
  const { plugin, model, state } = input;
  return {
    context: state.context,
    prompt: state.prompt,
    attachments: state.attachments.flatMap((attachment) =>
      attachment.kind === "plugin_resource" && attachment.pluginId === plugin.id
        ? [{ sourceId: attachment.sourceId, item: cloneAndFreeze(attachment.item) }]
        : [],
    ),
    attachmentSummaries: Object.freeze(
      state.attachments.map((attachment) => Object.freeze(summarizeComposerAttachment(attachment))),
    ),
    // Provider options are JSON on the wire.
    agent: {
      provider: state.provider,
      model: state.model,
      mode: state.mode,
      thinking: state.thinking,
      options: cloneAndFreeze(state.options as Record<string, JsonValue>),
      metadata: cloneAndFreeze(state.metadata),
    },
    setPrompt: (text) => model.setPrompt(text),
    insertText: (text) => model.insertText(text),
    focus(options) {
      // The Command Center, which may have run this command, gives focus back when it closes.
      clearCommandCenterFocusRestoreElement();
      return model.focus(options);
    },
    addAttachment({ sourceId, item }) {
      const source = plugin.attachmentSources.find((candidate) => candidate.id === sourceId);
      if (!source) throw new Error(`Unknown attachment source: ${sourceId}`);
      const attachment = createPluginResourceAttachment(
        {
          pluginId: plugin.id,
          sourceId,
          sourceTitle: plugin.i18n.resolve(source.title, plugin.locale),
          sourceIcon: source.icon,
        },
        ownCopy(item),
      );
      model.changeAttachments((current) =>
        current.some((candidate) => isPluginAttachment(candidate, plugin.id, sourceId, item.id))
          ? current
          : [...current, attachment],
      );
    },
    removeAttachment({ sourceId, itemId }) {
      model.changeAttachments((current) =>
        current.filter((candidate) => !isPluginAttachment(candidate, plugin.id, sourceId, itemId)),
      );
    },
    async exportAttachments(): Promise<PluginComposerAttachmentsSnapshot> {
      const current = model.getState().attachments;
      const imageIds = current
        .filter(
          (attachment): attachment is Extract<UserComposerAttachment, { kind: "image" }> =>
            attachment.kind === "image",
        )
        .map((attachment) => attachment.metadata.id);
      if (imageIds.length > 0) {
        await Promise.all(imageIds.map((id) => retainPinnedUploadAttachmentId(id)));
      }
      return Object.freeze({
        version: 1 as const,
        items: Object.freeze(
          current.map((attachment) => Object.freeze(summarizeComposerAttachment(attachment))),
        ),
        payload: cloneAndFreeze(current as unknown as JsonValue),
      });
    },
    restoreAttachments(snapshot: PluginComposerAttachmentsSnapshot): void {
      const rawItems =
        snapshot && snapshot.version === 1 && Array.isArray(snapshot.payload)
          ? snapshot.payload
          : [];
      const parsed: UserComposerAttachment[] = [];
      for (const entry of rawItems) {
        const result = UserComposerAttachmentSchema.safeParse(entry);
        if (result.success) {
          parsed.push(normalizeComposerAttachment(result.data));
        }
      }
      model.changeAttachments((current) => {
        if (parsed.length === 0) return current;
        const seen = new Set<string>();
        for (const existing of current) {
          const identity = composerAttachmentIdentity(existing);
          if (identity) seen.add(identity);
        }
        const additions: UserComposerAttachment[] = [];
        for (const candidate of parsed) {
          const identity = composerAttachmentIdentity(candidate);
          if (identity && seen.has(identity)) continue;
          if (identity) seen.add(identity);
          additions.push(ownCopy(candidate));
        }
        return additions.length > 0 ? [...current, ...additions] : current;
      });
    },
    setProvider: (provider) => model.setProvider(provider),
    setModel: (modelId) => model.setModel(modelId),
    setMode: (modeId) => model.setMode(modeId),
    setThinking: (thinkingOptionId) => model.setThinking(thinkingOptionId),
    setOptions: (patch) => model.setOptions(ownCopy(patch)),
    setMetadata: (patch) => model.setMetadata(ownCopy(patch)),
  };
}
