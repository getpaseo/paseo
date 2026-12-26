import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export interface FakeClaudeExecutable {
  path: string;
  /**
   * Rewrite the executable in place, as `claude update` does, advertising these models. Each
   * install grows the file, so it reads as a change even within one timestamp tick.
   */
  install(models: string[]): Promise<void>;
  /** While broken, the initialize handshake fails. Leaves the executable untouched. */
  setBroken(broken: boolean): Promise<void>;
  /** How many initialize handshakes were attempted. */
  probeCount(): Promise<number>;
}

/**
 * A `claude` that answers `--version` and the SDK's initialize handshake, so the real client,
 * discovery and fingerprint run against a real file. POSIX only: it relies on the shebang.
 */
export async function createFakeClaudeExecutable(
  dir: string,
  models: string[],
): Promise<FakeClaudeExecutable> {
  const executable = path.join(dir, "claude");
  const probeLog = path.join(dir, "probes");
  const brokenFlag = path.join(dir, "broken");
  let installedSize = 0;

  async function install(releaseModels: string[]): Promise<void> {
    const response = {
      claude_code_version: "2.1.400",
      account: { apiProvider: "firstParty" },
      models: releaseModels.map((id, index) => ({
        value: index === 0 ? "default" : id,
        resolvedModel: id,
        displayName: id,
        description: id,
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high"],
        supportsFastMode: true,
      })),
    };
    const script = `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  console.log("2.1.400 (Claude Code)");
  process.exit(0);
}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.request?.subtype !== "initialize") return;
  fs.appendFileSync(${JSON.stringify(probeLog)}, "probe\\n");
  if (fs.existsSync(${JSON.stringify(brokenFlag)})) process.exit(1);
  console.log(JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: message.request_id,
      response: ${JSON.stringify(response)},
    },
  }));
});
`;
    // Pad past the previous install, so shorter model names cannot keep the size.
    const unpaddedSize = Buffer.byteLength(`${script}//\n`);
    installedSize = Math.max(unpaddedSize, installedSize + 1);
    const padding = "+".repeat(installedSize - unpaddedSize);
    await writeFile(executable, `${script}//${padding}\n`, { mode: 0o755 });
  }

  await install(models);

  return {
    path: executable,
    install,
    async setBroken(broken) {
      if (broken) await writeFile(brokenFlag, "");
      else await rm(brokenFlag, { force: true });
    },
    async probeCount() {
      const log = await readFile(probeLog, "utf8").catch(() => "");
      return log.split("\n").filter(Boolean).length;
    },
  };
}
