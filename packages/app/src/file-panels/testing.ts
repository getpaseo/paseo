import type { PanelInstanceIdentity } from "@/panels/panel-instance-attributes";
import { createInstalledPlugin } from "@/test/installed-plugin";
import { resolveFilePanel } from "./resolve";
import { FilePanelChoiceModel } from "./choice/model";
import { registerFilePanelChoice } from "./choice/registry";
import { hostFilePanels, type FilePanel } from "./panels";
export { filePanelChoiceListenerCount } from "./choice/registry";

export function registerMarkdownTabWithTwoChoices(identity: PanelInstanceIdentity, path: string) {
  const choice = new FilePanelChoiceModel<FilePanel>({ remember() {} });
  const plugin = createInstalledPlugin(identity.workspace.serverId);
  const candidates = hostFilePanels([
    {
      ...plugin,
      filePanels: [
        {
          id: "rich",
          title: "Rich Markdown",
          icon: "FileText",
          files: { extensions: ["md"] },
          Component: () => null,
        },
      ],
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
    unregister() {
      unregister();
      plugin.lifetime.abort();
      plugin.queryClient.clear();
    },
  };
}
