import { execFile } from "node:child_process";
import { isIP } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { formatHostForHttpUrl } from "./listeners.js";

type IpFamily = "ipv4" | "ipv6";

interface PortRange {
  start: number;
  end: number;
}

interface ExcludedPortDiagnosticInput {
  error: unknown;
  platform?: NodeJS.Platform;
  readRanges?: (family: IpFamily) => Promise<string>;
}

const execFileAsync = promisify(execFile);
// A cold netsh has taken over 7s, a warm one about 50ms.
const NETSH_TIMEOUT_MS = 15_000;
const ExcludedPortCandidateSchema = z.object({
  syscall: z.literal("listen"),
  code: z.literal("EACCES"),
  address: z.string(),
  port: z.int().min(1).max(65535),
});

async function readExcludedTcpRanges(family: IpFamily): Promise<string> {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const netsh = path.win32.join(systemRoot, "System32", "netsh.exe");
  const args = ["interface", family, "show", "excludedportrange", "protocol=tcp"];
  const { stdout } = await execFileAsync(netsh, args, {
    windowsHide: true,
    timeout: NETSH_TIMEOUT_MS,
  });
  return stdout;
}

// Ignore "*" rows: administered exclusions permit binding; only non-star ranges fail with EACCES.
function findExcludedRange(output: string, port: number): PortRange | null {
  for (const [, first, last] of output.matchAll(/^[^\S\r\n]*(\d+)[ \t]+(\d+)[ \t]*\r?$/gm)) {
    const start = Number(first);
    const end = Number(last);
    if (start <= port && port <= end) return { start, end };
  }
  return null;
}

function familiesToCheck(address: string): IpFamily[] {
  const version = isIP(address);
  if (version === 4) return ["ipv4"];
  if (version === 6) return address === "::" ? ["ipv6", "ipv4"] : ["ipv6"];
  return [];
}

export async function describeWindowsExcludedPort({
  error,
  platform = process.platform,
  readRanges = readExcludedTcpRanges,
}: ExcludedPortDiagnosticInput): Promise<string | null> {
  if (platform !== "win32" || !(error instanceof Error)) return null;
  const candidate = ExcludedPortCandidateSchema.safeParse(error);
  if (!candidate.success) return null;

  const { address, port } = candidate.data;
  const families = familiesToCheck(address);
  if (families.length === 0) return null;

  const outputs = await Promise.all(families.map((family) => readRanges(family).catch(() => "")));
  const range = findExcludedRange(outputs.join("\n"), port);
  if (!range) return null;

  const endpoint = `${formatHostForHttpUrl(address)}:${port}`;
  const exclusion =
    range.start === range.end ? `port ${range.start}` : `range ${range.start}–${range.end}`;
  return (
    `Cannot listen on ${endpoint} (Windows excluded TCP ${exclusion}). Choose a free port outside the excluded ranges. ` +
    "Change daemon.listen in config.json or with paseo daemon config set daemon.listen <host>:<port>. For paseo daemon run, set PASEO_LISTEN."
  );
}
