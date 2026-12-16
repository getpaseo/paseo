import { bench, describe } from "vitest";
import type { CommandCenterWorkspaceResult } from "./results";
import { createNameTypoMatcher } from "./name-typo";
import { createWorkspaceRanker } from "./workspace-search";

const rows = Array.from(
  { length: 5_000 },
  (_, index): CommandCenterWorkspaceResult => ({
    kind: "workspace",
    id: String(index),
    workspaceId: String(index),
    serverId: index % 2 === 0 ? "desktop" : "laptop",
    title: index % 97 === 0 ? "Payments migration" : `Service ${index} rollout`,
    subtitle: `Platform · feature/service-${index}`,
    project: { viewKey: "platform", name: "Platform", iconDataUri: null },
    agents: [
      { id: "1", title: "Review deployment checklist", provider: "mock" },
      { id: "2", title: "Verify staging metrics", provider: "mock" },
      { id: "3", title: "Investigate timeout regression", provider: "mock" },
    ],
    activityAt: null,
    changeRequestNumber: null,
    matchedAgent: null,
    archived: false,
    background: false,
    run() {},
    openAgent() {},
  }),
);

const queries = ["pay", "paymetns", "rolluot", "timeotu", "unmatched"];
const baseline = createWorkspaceRanker();
const withTypos = createWorkspaceRanker();

describe("5,000 workspaces and 15,000 agent titles, five consecutive queries", () => {
  bench("existing ranking", () => {
    for (const query of queries) baseline({ workspaces: rows, query });
  });
  bench("existing ranking and bounded typo fallback", () => {
    for (const query of queries) {
      const strong = withTypos({ workspaces: rows, query });
      const matchesName = createNameTypoMatcher(query);
      if (matchesName) withTypos.typos(rows, new Set(strong.map((row) => row.id)), matchesName);
    }
  });
});
