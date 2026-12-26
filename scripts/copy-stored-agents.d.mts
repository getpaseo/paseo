export function copyStoredAgents<Copied>(
  sourceHome: string,
  targetHome: string,
  copyJsonDirectory: (source: string, target: string) => Copied,
): Copied | { files: number; bytes: number; skippedMissing: string[] };
