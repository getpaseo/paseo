import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "@playwright/test";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectDaemonClient } from "./daemon-client-loader";

function getPaseoHome(): string {
  const paseoHome = process.env.E2E_PASEO_HOME;
  if (!paseoHome)
    throw new Error("E2E_PASEO_HOME is not set (expected from the Playwright worker fixture).");
  return paseoHome;
}

export async function setDaemonUploadLimit(maxFileBytes: number): Promise<void> {
  const configPath = path.join(getPaseoHome(), "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(
    configPath,
    JSON.stringify({
      ...config,
      daemon: {
        ...config.daemon,
        uploads: { ...config.daemon?.uploads, maxFileBytes },
      },
    }),
  );

  const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "daemon-upload-limit" });
  try {
    expect((await client.reloadDaemonConfig()).appliedPaths).toContain("daemon.uploads");
  } finally {
    await client.close();
  }
}
