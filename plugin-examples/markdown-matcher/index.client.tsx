import { openExternalUrl, type PluginClientContext } from "@getpaseo/plugin/client";
import { IncidentScreen } from "./client/incident";

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "incident",
    title: (params) => params.incident ?? "Incident",
    Component: IncidentScreen,
  });

  // Registered first because the ticket pattern below matches `INC-1234` too,
  // and the earlier registration wins. Any `style` drops the link color and underline.
  client.addMarkdownMatcher({
    id: "incident",
    pattern: /\bINC-\d{3,8}\b/,
    style: { color: "statusWarning", backgroundColor: "surface2" },
    onPress({ match, context, openScreen }) {
      openScreen({ screenId: "incident", params: { incident: match.text, from: context } });
    },
  });

  // No `style`: this reads and behaves like a link.
  client.addMarkdownMatcher({
    id: "ticket",
    pattern: /\b[A-Z]{2,5}-\d+\b/,
    onPress: ({ match }) => openExternalUrl(`https://example.com/tickets/${match.text}`),
  });
  return () => {};
}
