export interface Decision {
  id: string;
  title: string;
}

export const OPEN_DECISIONS: Decision[] = [
  { id: "migration", title: "Approve the migration" },
  { id: "docs", title: "Merge the docs" },
  { id: "release", title: "Ship the release" },
];

export const DONE_DECISIONS: Decision[] = [
  { id: "logo", title: "Pick a logo" },
  { id: "cli", title: "Rename the CLI" },
];

export const RECENT_DECISIONS: Decision[] = [
  { id: "pricing", title: "Change the pricing page" },
  { id: "beta", title: "Open the beta" },
];

export function findDecision(id: string): Decision | undefined {
  return [...OPEN_DECISIONS, ...DONE_DECISIONS, ...RECENT_DECISIONS].find(
    (decision) => decision.id === id,
  );
}
