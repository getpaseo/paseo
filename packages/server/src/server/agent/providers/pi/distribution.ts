import { createReadStream } from "node:fs";
import { access, open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import {
  fetchReleaseField,
  fetchReleaseText,
  resolveExecutablePath,
  type LatestReleaseLookup,
} from "../release-check.js";

/**
 * The harnesses that install as `pi`: upstream pi (TypeScript), pi-rust (a Rust port) and
 * Pi-Bolt (upstream pi compiled ahead of time). Each has its own releases and updater.
 */
export type PiDistributionKind = "pi" | "pi-rust" | "pi-bolt";

export interface PiDistribution {
  kind: PiDistributionKind;
  /**
   * Set when a package manager owns the install and the harness's own `update --self` would
   * refuse to replace it. Null leaves the update to the harness.
   */
  manager: PiPackageManager | null;
}

export interface PiPackageManager {
  name: "homebrew" | "npm" | "bun" | "scoop" | "mise" | "cargo";
  command: string;
  args: string[];
}

export const PI_DISTRIBUTIONS: Record<
  PiDistributionKind,
  { name: string; installUrl: string; homebrewFormula: string; homebrewVersionUrl: string }
> = {
  pi: {
    name: "Pi",
    installUrl: "https://pi.dev/docs/latest/quickstart",
    homebrewFormula: "pi-coding-agent",
    homebrewVersionUrl: "https://formulae.brew.sh/api/formula/pi-coding-agent.json",
  },
  "pi-rust": {
    name: "pi-rust",
    installUrl: "https://pi-rust.com/install/",
    homebrewFormula: "yannelli/tap/pi",
    homebrewVersionUrl:
      "https://raw.githubusercontent.com/yannelli/homebrew-tap/HEAD/Formula/pi.rb",
  },
  "pi-bolt": {
    name: "Pi-Bolt",
    installUrl: "https://pi-bolt.opensec.in/docs/installation.html",
    homebrewFormula: "opensec-git/tap/pi-bolt",
    homebrewVersionUrl:
      "https://raw.githubusercontent.com/opensec-git/homebrew-tap/HEAD/Formula/pi-bolt.rb",
  },
};

const NATIVE_MAGICS = [
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64-bit
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32-bit
  [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64-bit (swapped)
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32-bit (swapped)
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O fat binary
  [0xca, 0xfe, 0xba, 0xbf], // Mach-O fat binary (64-bit)
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x4d, 0x5a], // PE (MZ)
];

export function isNativeExecutable(bytes: Uint8Array): boolean {
  return NATIVE_MAGICS.some((magic) => magic.every((byte, index) => bytes[index] === byte));
}

async function startsAsNativeExecutable(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return isNativeExecutable(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/** pi-rust exports `PI_RUST_VERSION` to extensions, so the name is inside its executable. */
const PI_RUST_MARKER = Buffer.from("PI_RUST_VERSION");

async function fileContains(file: string, marker: Buffer): Promise<boolean> {
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) {
    const window = Buffer.concat([tail, chunk as Buffer]);
    if (window.includes(marker)) return true;
    tail = window.subarray(-(marker.length - 1));
  }
  return false;
}

/**
 * The formula name in a Homebrew keg path such as `/opt/homebrew/Cellar/pi/1.0.0/bin/pi`,
 * with the `brew` that owns that prefix.
 */
function homebrewKegOf(executablePath: string): { brew: string; formula: string } | null {
  const match = executablePath.match(/^(.*)\/Cellar\/([^/]+)\//);
  return match ? { brew: join(match[1], "bin", "brew"), formula: match[2] } : null;
}

async function detectKind(
  executablePath: string,
  versionOutput: string,
): Promise<PiDistributionKind> {
  // Pi-Bolt names itself in `--version`, whether launched directly or through a wrapper.
  if (versionOutput.startsWith("Pi-Bolt ")) return "pi-bolt";
  // Upstream pi also ships native builds, so a native executable alone is not pi-rust.
  const piRust =
    (await startsAsNativeExecutable(executablePath)) &&
    (await fileContains(executablePath, PI_RUST_MARKER));
  return piRust ? "pi-rust" : "pi";
}

function homebrewManager(path: string, kind: PiDistributionKind): PiPackageManager | null {
  const keg = homebrewKegOf(path);
  const formula = PI_DISTRIBUTIONS[kind].homebrewFormula;
  // A keg of another formula (such as a Homebrew node) does not mean Homebrew owns this pi.
  if (keg?.formula !== basename(formula)) return null;
  return { name: "homebrew", command: keg.brew, args: ["upgrade", formula] };
}

/** How Pi-Bolt's docs update an npm, Bun, Scoop or mise install; its own updater only prints it. */
async function piBoltManager(command: string, path: string): Promise<PiPackageManager | null> {
  const npmArgs = ["install", "-g", "--allow-scripts=pi-bolt", "pi-bolt@latest"];
  if (path.includes("/.bun/install/global/node_modules/pi-bolt/")) {
    return { name: "bun", command: "bun", args: ["add", "-g", "--trust", "pi-bolt@latest"] };
  }
  const npmPrefix = path.match(/^(.*)\/lib\/node_modules\/pi-bolt\//)?.[1];
  if (npmPrefix) return { name: "npm", command: join(npmPrefix, "bin", "npm"), args: npmArgs };
  // On Windows npm puts a shim beside its `node_modules` instead of a symlink into it.
  const besideShim = join(dirname(command), "node_modules", "pi-bolt");
  if (
    await access(besideShim).then(
      () => true,
      () => false,
    )
  ) {
    return { name: "npm", command: "npm", args: npmArgs };
  }
  if (/\/scoop\/(apps\/pi-bolt|shims)\//i.test(path)) {
    return { name: "scoop", command: "scoop", args: ["update", "pi-bolt"] };
  }
  const miseTool = path.match(/\/mise\/installs\/([^/]*pi-bolt[^/]*)\//i)?.[1];
  if (miseTool) {
    const tool = miseTool.startsWith("github-") ? "github:opensec-git/Pi-Bolt" : "pi-bolt";
    return { name: "mise", command: "mise", args: ["upgrade", "--bump", tool] };
  }
  return null;
}

/** pi-rust's updater refuses a binary in Cargo's bin directory: that one is built by Cargo. */
function cargoManager(path: string): PiPackageManager | null {
  const cargoHome = process.env.CARGO_HOME || join(homedir(), ".cargo");
  const binDirectory = join(cargoHome, "bin").replaceAll("\\", "/");
  if (posix.dirname(path) !== binDirectory) return null;
  return {
    name: "cargo",
    command: "cargo",
    args: [
      "install",
      "--locked",
      "--git",
      "https://github.com/yannelli/pi-rust",
      "pi-coding-agent",
    ],
  };
}

export async function detectPiDistribution(input: {
  command: string;
  versionOutput: string;
}): Promise<PiDistribution> {
  const executablePath = await resolveExecutablePath(input.command);
  const kind = await detectKind(executablePath, input.versionOutput).catch(() => "pi" as const);
  const path = executablePath.replaceAll("\\", "/");
  let manager = homebrewManager(path, kind);
  if (!manager && kind === "pi-bolt") manager = await piBoltManager(input.command, path);
  if (!manager && kind === "pi-rust") manager = cargoManager(path);
  return { kind, manager };
}

/** The version a Homebrew formula offers, which can lag the upstream release. */
export async function fetchPiHomebrewVersion(
  kind: PiDistributionKind,
  signal: AbortSignal,
): Promise<string> {
  const url = PI_DISTRIBUTIONS[kind].homebrewVersionUrl;
  const text = await fetchReleaseText(url, signal);
  const version =
    kind === "pi"
      ? (JSON.parse(text) as { versions?: { stable?: string } }).versions?.stable
      : (text.match(/^\s*version\s+"([^"]+)"/m)?.[1] ??
        text.match(/releases\/download\/(?:pi-bolt-|bolt-)?v([^/]+)\//)?.[1]);
  if (!version) throw new Error(`${url} has no version`);
  return version;
}

async function lookupLatestGithubRelease(repo: string, signal: AbortSignal): Promise<string> {
  const tag = await fetchReleaseField({
    url: `https://api.github.com/repos/${repo}/releases/latest`,
    field: "tag_name",
    githubReleasePage: `https://github.com/${repo}/releases/latest`,
    signal,
  });
  // Tags look like `v1.2.3`, `pi-bolt-v1.2.3` or `bolt-v1.2.3`.
  return tag.replace(/^[a-z-]*v(?=\d)/i, "");
}

/** The release pi-rust's own installer installs. */
export const lookupLatestPiRustRelease: LatestReleaseLookup = ({ signal }) =>
  lookupLatestGithubRelease("yannelli/pi-rust", signal);

/** The release `pi-bolt update` installs on its default, stable, channel. */
export const lookupLatestPiBoltRelease: LatestReleaseLookup = ({ signal }) =>
  lookupLatestGithubRelease("opensec-git/Pi-Bolt", signal);

/** The command that replaces this install, relative to the configured CLI. */
export function piUpdateCommand(
  distribution: PiDistribution,
  cli: { command: string; args: string[] },
): { command: string; args: string[] } {
  if (distribution.manager) {
    const { command, args } = distribution.manager;
    return { command, args };
  }
  // `--self` updates the harness and leaves installed Pi packages alone.
  return { command: cli.command, args: [...cli.args, "update", "--self"] };
}

export function piVersionLabel(
  distribution: PiDistribution,
  versionOutput: string,
): string | undefined {
  const line = versionOutput.split("\n")[0]?.trim().replace(/^v/i, "");
  if (!line) return undefined;
  // pi-rust prints a bare number, which would read as upstream pi's version.
  return distribution.kind === "pi-rust" ? `${line} (pi-rust)` : line;
}

export function piUpdatedMessage(distribution: PiDistribution): string {
  return `${PI_DISTRIBUTIONS[distribution.kind].name} is updated. New agents use the new version; running agents keep theirs until restarted.`;
}
