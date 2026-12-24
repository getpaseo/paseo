import { readdir } from "node:fs/promises";
import { extname, join } from "node:path";

interface WindowsFindExecutableOptions {
  enumeratePathCandidates: (name: string) => Promise<string[]>;
  probeExecutable: (executablePath: string, timeoutMs: number) => Promise<boolean>;
  exists: (path: string) => boolean | Promise<boolean>;
  localAppData?: string;
  fallbackDirs?: readonly string[];
  probeTimeoutMs: number;
}

interface WindowsExecutableExistsOptions {
  exists: (path: string) => boolean;
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function enumerateLiteralPathCandidates(executablePath: string): string[] {
  if (extname(executablePath)) {
    return [executablePath];
  }
  return [
    executablePath,
    `${executablePath}.exe`,
    `${executablePath}.cmd`,
    `${executablePath}.bat`,
    `${executablePath}.com`,
  ];
}

async function enumerateWingetPackageCandidates(
  name: string,
  localAppData: string | undefined,
): Promise<string[]> {
  if (!localAppData) {
    return [];
  }

  const wingetPackages = join(localAppData, "Microsoft", "WinGet", "Packages");
  let packageDirs: string[];
  try {
    const entries = await readdir(wingetPackages, { withFileTypes: true });
    packageDirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }

  const exeName = `${name}.exe`;
  return [
    ...packageDirs.map((packageDir) => join(wingetPackages, packageDir, exeName)),
    ...packageDirs.map((packageDir) => join(wingetPackages, packageDir, "bin", exeName)),
  ];
}

async function find(input: string, options: WindowsFindExecutableOptions): Promise<string | null> {
  if (hasPathSeparator(input)) {
    return findFirstProbeable(enumerateLiteralPathCandidates(input), options);
  }

  const pathCandidates = await options.enumeratePathCandidates(input);
  const pathMatch = await findFirstProbeable(pathCandidates, options);
  if (pathMatch) {
    return pathMatch;
  }

  const wingetCandidates = await enumerateWingetPackageCandidates(
    input,
    options.localAppData ?? process.env.LOCALAPPDATA,
  );
  const wingetMatch = await findFirstProbeable(wingetCandidates, options);
  if (wingetMatch || !options.fallbackDirs?.length) {
    return wingetMatch;
  }

  const fallbackCandidates = options.fallbackDirs.flatMap((dir) =>
    enumerateLiteralPathCandidates(join(dir, input)),
  );
  return findFirstProbeable(fallbackCandidates, options);
}

async function findFirstProbeable(
  candidates: string[],
  options: WindowsFindExecutableOptions,
): Promise<string | null> {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (!(await options.exists(candidate))) {
      continue;
    }
    if (await options.probeExecutable(candidate, options.probeTimeoutMs)) {
      return candidate;
    }
  }
  return null;
}

function exists(executablePath: string, options: WindowsExecutableExistsOptions): string | null {
  for (const candidate of enumerateLiteralPathCandidates(executablePath)) {
    if (options.exists(candidate)) {
      return candidate;
    }
  }
  return null;
}

export const windowsExecutableResolution = {
  exists,
  find,
};
