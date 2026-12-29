import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  // Apps older than this API have no addUserMessageAction.
  if (!client.addUserMessageAction) return () => {};
  return client.addUserMessageAction({
    id: "use-again",
    title: "Use this text again",
    icon: "CornerDownLeft",
    // A message can hold only pictures.
    isVisible: ({ message }) => message.text.trim() !== "",
    async onPress({ agent, message, composers }) {
      const composer = composers({ agentId: agent.id })[0];
      if (!composer) throw new Error("This chat has no message box here.");
      composer.insertText(message.text);
      await composer.focus();
    },
  });
}
