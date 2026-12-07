import type { PluginClientContext } from "@getpaseo/plugin/client";
import { DecisionPanel, decisionParams } from "./client/decision-panel";
import { Inbox } from "./client/inbox";
import { RecentDecisionsItem } from "./client/recent";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "inbox", title: "Inbox", Component: Inbox });
  client.addSidebarHeaderItem({
    id: "recent",
    title: "Recent decisions",
    Component: RecentDecisionsItem,
  });
  client.addWorkspacePanel({
    id: "decision",
    title: "Decision",
    icon: "Scale",
    params: decisionParams,
    identity: (params) => params.decision,
    Component: DecisionPanel,
  });

  client.addAction({
    id: "open",
    title: "Open Inbox",
    icon: "Inbox",
    context: "global",
    run: ({ openScreen }) => openScreen({ screenId: "inbox" }),
  });
  // No `run`: these do something only while a list or a decision panel handles them.
  client.addAction({ id: "decision.next", title: "Next decision", context: "global" });
  client.addAction({ id: "decision.previous", title: "Previous decision", context: "global" });
  client.addAction({ id: "decision.submit", title: "Submit decision", context: "global" });
  client.addAction({
    id: "decision.compare",
    title: "Compare decisions",
    icon: "Columns2",
    context: "workspace",
    run({ workspaceLayout }) {
      const first = workspaceLayout.open({
        panelId: "decision",
        params: { decision: "migration" },
      });
      workspaceLayout.open(
        { panelId: "decision", params: { decision: "release" } },
        {
          placement: first.paneId
            ? { type: "split", paneId: first.paneId, side: "right" }
            : { type: "focused" },
        },
      );
    },
  });

  client.addKeybinding({ action: "open", combo: "Mod+Shift+I" });
  client.addKeybinding({ action: "decision.next", combo: "J", when: { scope: "list" } });
  client.addKeybinding({ action: "decision.previous", combo: "K", when: { scope: "list" } });
  client.addKeybinding({
    action: "decision.submit",
    combo: "Mod+Enter",
    when: { scope: "decision" },
  });

  client.addCommandCenterItem({ id: "open-inbox", action: "open", keywords: ["decisions"] });
  client.addCommandCenterItem({ id: "compare", action: "decision.compare" });
  // Runs the mounted list's handler, the same one J reaches.
  client.addCommandCenterItem({ id: "next-decision", action: "decision.next" });
  return () => {};
}
