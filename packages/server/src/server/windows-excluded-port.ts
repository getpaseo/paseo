import { execFile } from "node:child_process";
import { isIP } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { formatHostForHttpUrl } from "./listeners.js";

type IpFamily = "ipv4" | "ipv6";

interface ExcludedPortDiagnosticInput {
  error: unknown;
  platform?: NodeJS.Platform;
  readRanges?: (family: IpFamily) => Promise<string>;
}

const execFileAsync = promisify(execFile);
const ExcludedPortCandidateSchema = z.object({
  syscall: z.literal("listen"),
  code: z.enum(["EACCES", "EADDRINUSE"]),
  address: z.string(),
  port: z.int().min(1).max(65535),
});

async function readExcludedTcpRanges(family: IpFamily): Promise<string> {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const netsh = path.win32.join(systemRoot, "System32", "netsh.exe");
  const args = ["interface", family, "show", "excludedportrange", "protocol=tcp"];
  const { stdout } = await execFileAsync(netsh, args, { windowsHide: true, timeout: 3_000 });
  return stdout;
}

function findExcludedRange(output: string, port: number): string | null {
  for (const [, first, last] of output.matchAll(
    /^[^\S\r\n]*(\d+)[ \t]+(\d+)[ \t]*\*?[ \t]*\r?$/gm,
  )) {
    if (Number(first) <= port && port <= Number(last)) return `${first}–${last}`;
  }
  return null;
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
  const version = isIP(address);
  if (!version) return null;
  const family = version === 4 ? "ipv4" : "ipv6";
  const output = await readRanges(family).catch(() => "");
  const range = findExcludedRange(output, port);
  if (!range) return null;

  const endpoint = `${formatHostForHttpUrl(address)}:${port}`;
  return (
    `Cannot listen on ${endpoint} (Windows excluded TCP range ${range}). Choose a free port outside the excluded ranges. ` +
    "Change daemon.listen in config.json or with paseo daemon config set daemon.listen <host>:<port>. For paseo daemon run, set PASEO_LISTEN."
  );
}
