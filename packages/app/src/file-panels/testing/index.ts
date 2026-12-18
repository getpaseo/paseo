import type { PanelInstanceIdentity } from "@/panels/panel-instance-attributes";
import { createInstalledPlugin, disposeInstalledPlugin } from "@/test/installed-plugin";
import { resolveFilePanel } from "../resolve";
import { FilePanelChoiceModel } from "../choice/model";
import { registerFilePanelChoice } from "../choice/registry";
import { filePanelCatalog } from "../catalog";
import type { FilePanel, PluginFilePanel } from "../panels";
import { filePanelChoiceListenerCount as countListeners } from "../choice/registry";

export function registerMarkdownTabWithTwoChoices(identity: PanelInstanceIdentity, path: string) {
  const choice = new FilePanelChoiceModel<FilePanel>({ remember() {} });
  const plugin = createInstalledPlugin(identity.workspace.serverId);
  const contribution: PluginFilePanel["contribution"] = {
    id: "rich",
    title: "Rich Markdown",
    icon: "FileText",
    files: { extensions: ["md"] },
    Component: () => null,
  };
  const candidates = filePanelCatalog<PluginFilePanel>([
    {
      id: `plugin:${plugin.id}/${contribution.id}`,
      builtin: false,
      files: contribution.files,
      plugin,
      contribution,
    },
  ]);
  choice.observe({
    targetKey: path,
    presentable: true,
    lineNavigation: null,
    resolution: resolveFilePanel({
      file: { path, kind: "text" },
      candidates,
      associations: {},
      choice: null,
    }),
  });
  const unregister = registerFilePanelChoice(identity, choice);
  return {
    choice,
    async unregister() {
      unregister();
      await disposeInstalledPlugin(plugin);
    },
  };
}

export function filePanelChoiceListenerCount() {
  if (!countListeners) throw new Error("Listener inspection requires a test build");
  return countListeners();
}
