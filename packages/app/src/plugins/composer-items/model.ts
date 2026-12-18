import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginComposer } from "@getpaseo/plugin/client";
import type { UserComposerAttachment } from "@/attachments/types";
import type { ComposerModel, ComposerState } from "@/composer/model";
import type { InstalledPlugin } from "../types";
import {
  createPluginResourceAttachment,
  type PluginResourceComposerAttachment,
} from "../attachments/model";
import { cloneAndFreeze, ownCopy } from "../freeze";
import { clearCommandCenterFocusRestoreElement } from "@/utils/command-center-focus-restore";

function isOwnPluginAttachment(
  attachment: PluginResourceComposerAttachment,
  pluginId: string,
): boolean {
  // A source host tag marks a snapshot from another installation of the plugin.
  return attachment.sourceServerId === undefined && attachment.pluginId === pluginId;
}

function matchesOwnPluginAttachment(
  attachment: UserComposerAttachment,
  pluginId: string,
  sourceId: string,
  itemId?: string,
): boolean {
  return (
    attachment.kind === "plugin_resource" &&
    isOwnPluginAttachment(attachment, pluginId) &&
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
      attachment.kind === "plugin_resource" && isOwnPluginAttachment(attachment, plugin.id)
        ? [{ sourceId: attachment.sourceId, item: cloneAndFreeze(attachment.item) }]
        : [],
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
        current.some((candidate) =>
          matchesOwnPluginAttachment(candidate, plugin.id, sourceId, item.id),
        )
          ? current
          : [...current, attachment],
      );
    },
    removeAttachment({ sourceId, itemId }) {
      model.changeAttachments((current) =>
        current.filter(
          (candidate) => !matchesOwnPluginAttachment(candidate, plugin.id, sourceId, itemId),
        ),
      );
    },
    setProvider: (provider) => model.setProvider(provider),
    setModel: (modelId) => model.setModel(modelId),
    setMode: (modeId) => model.setMode(modeId),
    setThinking: (thinkingOptionId) => model.setThinking(thinkingOptionId),
    setOptions: (patch) => model.setOptions(ownCopy(patch)),
    setMetadata: (patch) => model.setMetadata(ownCopy(patch)),
  };
}
