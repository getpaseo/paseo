import type { PanelInstanceIdentity } from "@/panels/panel-instance-attributes";
import { filePanelCatalog, sourceFilePanel } from "./catalog";
import { FilePanelChoiceModel } from "./choice/model";
import { registerFilePanelChoice } from "./choice/registry";
import type { FilePanel } from "./panels";
export { filePanelChoiceListenerCount } from "./choice/registry";

export function registerMarkdownTabWithTwoChoices(identity: PanelInstanceIdentity, path: string) {
  const choice = new FilePanelChoiceModel<FilePanel>({ remember() {} });
  const markdown = filePanelCatalog([]).find((panel) => panel.id === "builtin:markdown")!;
  choice.observe({
    targetKey: path,
    presentable: true,
    lineNavigation: null,
    resolution: {
      panel: markdown,
      candidates: [markdown, sourceFilePanel],
      selectorKey: "ext:md",
      associatedPanelId: null,
    },
  });
  return { choice, unregister: registerFilePanelChoice(identity, choice) };
}
