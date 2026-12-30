// Cases shared by the tab strip fixture bundle and its driver test, so a chip added to a strip is
// also a chip the test checks.

// Split panes draw their own actions beside the rail. These label mixes made Yoga under-shrink the
// row, which pushed the add button under those actions. `cap` is each tab's share of the space the
// pane actions and the add button leave.
export const SPLIT_STRIPS = [
  { name: "split", width: 400, cap: 73, tabs: ["lead", "diff", "agent", "path"] },
  // The same mix with a title far wider than the maximum tab.
  { name: "splitwide", width: 400, cap: 73, tabs: ["lead", "diff", "agent", "wide"] },
  // Short chips at or near the minimum beside a long one.
  { name: "splitshort", width: 380, cap: 68, tabs: ["hi", "files", "agent", "long"] },
];
