import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Locates a stopped daemon's persisted agent JSON record under `$PASEO_HOME/agents`, applies an
 * in-place mutation, and writes it back atomically-enough for test fixtures. Ignores only missing
 * candidate paths (`ENOENT`) while propagating malformed JSON or write errors.
 */
export async function editStoredAgentRecord(
  paseoHome: string,
  agentId: string,
  mutate: (record: Record<string, unknown>) => void,
): Promise<void> {
  const agentsDir = path.join(paseoHome, "agents");
  const projectDirs = await readdir(agentsDir, { withFileTypes: true });
  for (const dir of projectDirs) {
    if (!dir.isDirectory()) continue;
    const candidate = path.join(agentsDir, dir.name, `${agentId}.json`);
    let raw: string;
    try {
      raw = await readFile(candidate, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    mutate(parsed);
    await writeFile(candidate, `${JSON.stringify(parsed, null, 2)}\n`);
    return;
  }
  throw new Error(`Persisted record not found for ${agentId} under ${agentsDir}`);
}
