import compareVersions from "semver/functions/compare.js";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { execCommand } from "../../../utils/spawn.js";
import { findExecutable } from "../../../executable-resolution/executable-resolution.js";

const LockfileSchema = z.object({
  lockfileVersion: z.number().min(2),
  packages: z.record(
    z.string(),
    z.object({
      version: z.string().optional(),
      resolved: z.string().optional(),
      integrity: z.string().optional(),
    }),
  ),
});

const BunLockfileSchema = z.object({
  lockfileVersion: z.number().min(0),
  packages: z.record(z.string(), z.array(z.unknown())),
});

interface NpmPackageManager {
  kind: "npm" | "bun";
  executable: string;
}

const NPM_SOURCE_PATTERN =
  /^(?<name>(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(?<spec>[^:@/\\]+))?$/;

export function isNpmSource(source: string): boolean {
  return source.startsWith("npm:") || NPM_SOURCE_PATTERN.test(source);
}

function parseNpmSource(source: string): { packageName: string; requestedSpec: string } {
  const spec = source.replace(/^npm:/, "");
  const match = NPM_SOURCE_PATTERN.exec(spec);
  if (!match?.groups) {
    throw new Error(
      `Invalid npm plugin source: ${source}. Use npm:package or npm:@scope/package@version, tag, or range.`,
    );
  }
  const requestedSpec = match.groups.spec ?? "latest";
  if (!requestedSpec.trim() || requestedSpec !== requestedSpec.trim()) {
    throw new Error("An npm version, tag, or range must be non-empty without surrounding spaces");
  }
  return { packageName: match.groups.name, requestedSpec };
}

export async function acquireNpm(source: string, installRoot: string, target?: NpmArtifact) {
  const { packageName, requestedSpec } = parseNpmSource(source);
  await writeFile(
    path.join(installRoot, "package.json"),
    JSON.stringify({
      name: "paseo-plugin-installation",
      version: "1.0.0",
      private: true,
      dependencies: { [packageName]: requestedSpec },
    }),
  );
  const packageManager = await resolvePackageManager();
  const installArgs =
    packageManager.kind === "npm"
      ? [
          "install",
          "--ignore-scripts",
          "--legacy-peer-deps",
          "--no-audit",
          "--no-fund",
          "--package-lock=true",
          "--lockfile-version=3",
          "--omit-lockfile-registry-resolved=false",
          "--include=prod",
          "--omit=dev",
          "--global=false",
          "--workspaces=false",
        ]
      : ["install", "--ignore-scripts", "--no-progress"];
  await execCommand(packageManager.executable, installArgs, {
    cwd: installRoot,
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
  });
  const installed = await readNpmArtifact(installRoot, packageName);
  if (target && !isSameNpmArtifact({ installed, target })) {
    throw new Error(`npm artifact changed since review for ${packageName}`);
  }
  return { packageName, ...installed };
}

// Mirrors serve the reviewed tarball from their own URL, so the content hash identifies it.
export function isSameNpmArtifact({ installed, target }: NpmArtifactComparison): boolean {
  return installed.version === target.version && installed.integrity === target.integrity;
}

export interface NpmArtifact {
  version: string;
  resolved: string;
  integrity: string;
}

export interface NpmArtifactComparison {
  installed: NpmArtifact;
  target: NpmArtifact;
}

function stripJsoncTrailingCommas(text: string): string {
  let result = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      result += ch;
      continue;
    }
    if (ch === ",") {
      let next = index + 1;
      while (next < text.length && /\s/.test(text[next]!)) next += 1;
      if (text[next] === "}" || text[next] === "]") continue;
    }
    result += ch;
  }
  return result;
}

function defaultNpmTarballUrl(packageName: string, version: string): string {
  const unscoped = packageName.includes("/") ? packageName.split("/").at(-1)! : packageName;
  return `https://registry.npmjs.org/${packageName}/-/${unscoped}-${version}.tgz`;
}

async function readLockfileArtifact(
  installRoot: string,
  packageName: string,
): Promise<NpmArtifact> {
  try {
    const raw = await readFile(path.join(installRoot, "package-lock.json"), "utf8");
    const lock = LockfileSchema.parse(JSON.parse(raw));
    const artifact = lock.packages[`node_modules/${packageName}`];
    if (!artifact?.version || !artifact.resolved || !artifact.integrity) {
      throw new Error(`Missing npm artifact for ${packageName}`);
    }
    return {
      version: artifact.version,
      resolved: artifact.resolved,
      integrity: artifact.integrity,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const rawBunLock = await readFile(path.join(installRoot, "bun.lock"), "utf8");
  const bunLock = BunLockfileSchema.parse(JSON.parse(stripJsoncTrailingCommas(rawBunLock)));
  const entry = bunLock.packages[packageName];
  const spec = entry?.[0];
  const resolvedRaw = entry?.[1];
  const integrity = entry?.[3];
  const expectedPrefix = `${packageName}@`;
  if (
    typeof spec !== "string" ||
    !spec.startsWith(expectedPrefix) ||
    typeof integrity !== "string" ||
    integrity.length === 0
  ) {
    throw new Error(`Missing npm artifact for ${packageName}`);
  }
  const version = spec.slice(expectedPrefix.length);
  if (!version) {
    throw new Error(`Missing npm artifact for ${packageName}`);
  }
  const resolved =
    typeof resolvedRaw === "string" && resolvedRaw.length > 0
      ? resolvedRaw
      : defaultNpmTarballUrl(packageName, version);
  return { version, resolved, integrity };
}

export async function readNpmArtifact(
  installRoot: string,
  packageName: string,
): Promise<NpmArtifact> {
  const artifact = await readLockfileArtifact(installRoot, packageName);
  const installed = z
    .object({ name: z.string(), version: z.string() })
    .parse(
      JSON.parse(
        await readFile(path.join(installRoot, "node_modules", packageName, "package.json"), "utf8"),
      ),
    );
  const root = z
    .object({ dependencies: z.record(z.string(), z.string()) })
    .parse(JSON.parse(await readFile(path.join(installRoot, "package.json"), "utf8")));
  if (
    Object.keys(root.dependencies).length !== 1 ||
    !(packageName in root.dependencies) ||
    installed.name !== packageName ||
    installed.version !== artifact.version
  ) {
    throw new Error(
      `Installed npm package does not match its acquisition artifacts: ${packageName}`,
    );
  }
  return artifact;
}

export async function resolveNpm(
  packageName: string,
  selector: string,
  cwd: string,
): Promise<NpmArtifact> {
  // Validate selectors using the same grammar as installation; never interpret an update as another source.
  parseNpmSource(`npm:${packageName}@${selector}`);
  const packageManager = await resolvePackageManager();
  const args =
    packageManager.kind === "npm"
      ? ["view", `${packageName}@${selector}`, "version", "dist", "--json"]
      : ["info", `${packageName}@${selector}`, "--json"];
  const { stdout } = await execCommand(packageManager.executable, args, {
    cwd,
    timeout: 120_000,
    maxBuffer: 1024 * 1024,
  });
  const schema = z.object({
    version: z.string(),
    dist: z.object({ tarball: z.string().url(), integrity: z.string().min(1) }),
  });
  const raw: unknown = JSON.parse(stdout);
  const entries = z.array(schema).parse(Array.isArray(raw) ? raw : [raw]);
  const latest = entries.sort((a, b) => compareVersions(b.version, a.version))[0];
  if (!latest) throw new Error(`No npm version matches ${packageName}@${selector}`);
  return {
    version: latest.version,
    resolved: latest.dist.tarball,
    integrity: latest.dist.integrity,
  };
}

async function resolvePackageManager(): Promise<NpmPackageManager> {
  const npm = await findExecutable("npm");
  if (npm) return { kind: "npm", executable: npm };
  const bun = await findExecutable("bun");
  if (bun) return { kind: "bun", executable: bun };
  if (typeof process.versions.bun === "string") {
    return { kind: "bun", executable: process.execPath };
  }
  throw new Error(
    "npm is required on the daemon host (or Bun on PATH) to acquire or check npm plugins. Install Node.js with npm, or Bun, and make it available on the daemon's PATH.",
  );
}
