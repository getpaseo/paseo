import type { PluginClientContext } from "@getpaseo/plugin/client";
import { parseTable, SortableTable } from "./client/table";

export default function contribute(client: PluginClientContext) {
  // Apps older than this API have no addCodeBlockRenderer.
  if (!client.addCodeBlockRenderer) return () => {};
  return client.addCodeBlockRenderer({
    id: "table",
    languages: ["csv", "tsv"],
    // A plain function that picks an element. Hooks go in the component it returns.
    render({ code, language, phase, theme }) {
      // A half-written table would jump around, so keep the code block until the fence closes.
      if (phase === "streaming") return null;
      const table = parseTable(code, language === "tsv" ? "\t" : ",");
      // Anything this renderer cannot draw faithfully stays a code block.
      if (!table) return null;
      return <SortableTable table={table} theme={theme} />;
    },
  });
}
