import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { expect, test } from "vitest";
import { OmpAgentClient } from "./agent.js";

test("reopening an OMP session whose model cannot run Fast, with Fast remembered on, still opens", async () => {
  const client = new OmpAgentClient({ logger: pino({ level: "silent" }) });
  const cwd = mkdtempSync(path.join(tmpdir(), "omp-fast-resume-"));
  // A model OMP reports no Fast tier family for.
  const session = await client.createSession({
    provider: "omp",
    cwd,
    model: "openrouter/x-ai/grok-4.3",
  });
  await session.run("Reply with the single word ok.");
  const handle = session.describePersistence();
  await session.close();
  expect(handle?.nativeHandle).toBeTruthy();

  // The stored agent says Fast was on (as it was before the model could not run it).
  const reopened = await client.resumeSession(handle!, { providerOptions: { fast_mode: true } });
  await reopened.close();
}, 180_000);
