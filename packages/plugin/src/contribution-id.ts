export const CONTRIBUTION_ID = /^[a-z][a-z0-9-]*$/;

export function assertContributionId(value: string, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  const id = value.trim();
  if (!CONTRIBUTION_ID.test(id)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return id;
}
