import type { PluginClientContext } from "@getpaseo/plugin/client";
import { addAsideCommand } from "./client/aside";
import { OutlinePanel } from "./client/outline";
import { arrangeReviewLayout, FindingsPanel, ReviewPanel } from "./client/review";

export default function contribute(client: PluginClientContext) {
  addAsideCommand(client);

  client.addAgentPanel({
    id: "review",
    title: "Review",
    icon: "SearchCheck",
    Component: ReviewPanel,
  });
  client.addWorkspacePanel({
    id: "findings",
    title: "Findings",
    icon: "ListTodo",
    locations: ["explorer"],
    Component: FindingsPanel,
  });
  client.addCommandCenterItem({
    id: "review-layout",
    title: "Review layout",
    icon: "Columns2",
    context: "agent",
    onSelect: arrangeReviewLayout,
  });

  // The Explorer never takes focus, so the outline keeps following the file the user is in.
  client.addWorkspacePanel({
    id: "outline",
    title: "Outline",
    icon: "ListTree",
    locations: ["explorer"],
    Component: OutlinePanel,
  });
  client.addCommandCenterItem({
    id: "show-outline",
    title: "Show outline",
    icon: "ListTree",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "outline" });
    },
  });
  return () => {};
}
