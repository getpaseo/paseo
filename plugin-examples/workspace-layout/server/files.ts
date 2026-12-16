import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import { execCommand } from "@getpaseo/plugin/server";
import type { Finding, findingsRpc, Heading, outlineRpc } from "../shared/files";

const MAX_FINDINGS = 50;

export async function listFindings({ cwd }: RpcInput<typeof findingsRpc>) {
  const output = await grep(cwd, "(TODO|FIXME)");
  const findings: Finding[] = [];
  // `git grep -z -n` writes `path\0line\0text` for each match.
  for (const row of output.split("\n").slice(0, MAX_FINDINGS)) {
    const [path, line, text] = row.split("\0");
    if (path && line && text !== undefined) {
      findings.push({ path, line: Number(line), text: text.trim() });
    }
  }
  return { findings };
}

async function grep(cwd: string, pattern: string): Promise<string> {
  try {
    const args = ["grep", "--untracked", "-I", "-n", "-z", "-E", pattern];
    return (await execCommand("git", args, { cwd })).stdout;
  } catch (error) {
    // git grep exits with 1 when nothing matches.
    if ((error as { code?: unknown }).code === 1) return "";
    throw error;
  }
}

export async function readOutline({ cwd, path }: RpcInput<typeof outlineRpc>) {
  const lines = (await readFile(resolve(cwd, path), "utf8")).split("\n");
  const headings: Heading[] = [];
  let fenced = false;
  lines.forEach((text, index) => {
    if (text.startsWith("```")) fenced = !fenced;
    const match = fenced ? null : /^(#{1,6})\s+(.+)/.exec(text);
    if (match) headings.push({ level: match[1].length, title: match[2].trim(), line: index + 1 });
  });
  return { headings };
}
