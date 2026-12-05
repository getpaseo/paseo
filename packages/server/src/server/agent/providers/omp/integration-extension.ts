import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import type { AgentBackgroundWorkInput } from "../../background-work/index.js";

export const OMP_BACKGROUND_WORK_STATUS_KEY = "paseo:background-work";

export interface OmpIntegrationExtensionFile {
  path: string;
  cleanup(): Promise<void>;
}

const SAFE_JOB_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;

const jobSchema = z.object({
  id: z.string(),
  type: z.string(),
  label: z.string(),
  intent: z.string().optional(),
  command: z.string().optional(),
});

const statusSchema = z.object({
  v: z.literal(1),
  jobs: z.array(jobSchema),
});

type OmpBackgroundJob = z.infer<typeof jobSchema>;

function renderExtension(systemPrompt: string | undefined): string {
  return `const STATUS_KEY = ${JSON.stringify(OMP_BACKGROUND_WORK_STATUS_KEY)};
const POLL_INTERVAL_MS = 250;

export default function paseoIntegration(pi) {
  let ctx;
  let timer;
  let lastText;

  function stop() {
    clearInterval(timer);
    timer = undefined;
    ctx = undefined;
    lastText = undefined;
  }

  function publish() {
    try {
      const running = ctx.getAsyncJobSnapshot()?.running ?? [];
      const jobs = running.map((job) => ({
        id: job.id,
        type: job.type,
        label: job.label,
        intent: job.intent,
        command: job.command,
      }));
      const text = JSON.stringify({ v: 1, jobs });
      if (text === lastText) return;
      ctx.ui.setStatus(STATUS_KEY, text);
      lastText = text;
    } catch {
      // Background-work display must never break the OMP session.
    }
  }

  function start(sessionCtx) {
    stop();
    if (typeof sessionCtx.getAsyncJobSnapshot !== "function") return;
    ctx = sessionCtx;
    publish();
    timer = setInterval(publish, POLL_INTERVAL_MS);
    timer.unref?.();
  }

  ${
    systemPrompt
      ? `// Let OMP discover its own APPEND_SYSTEM.md before adding Paseo's instructions.
  pi.on("before_agent_start", (event) => {
    const append = ${JSON.stringify(systemPrompt)};
    return {
      systemPrompt: Array.isArray(event.systemPrompt)
        ? [...event.systemPrompt, append]
        : event.systemPrompt + "\\n\\n" + append,
    };
  });`
      : ""
  }
  pi.on("session_start", (_event, sessionCtx) => start(sessionCtx));
  pi.on("session_switch", (_event, sessionCtx) => start(sessionCtx));
  pi.on("session_shutdown", () => stop());
}
`;
}

export async function createOmpIntegrationExtensionFile(
  systemPrompt?: string,
): Promise<OmpIntegrationExtensionFile> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-omp-integration-"));
  const path = join(dir, "paseo-integration.mjs");
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await writeFile(path, renderExtension(systemPrompt), { mode: 0o600 });
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { path, cleanup };
}

function parseStatusJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toBackgroundWork(job: OmpBackgroundJob, canStop: boolean): AgentBackgroundWorkInput {
  const description = job.intent ?? job.label;
  if (job.type === "bash") {
    return {
      id: job.id,
      kind: "shell",
      description,
      command: job.command ?? job.label,
      canStop,
    };
  }
  return {
    id: job.id,
    kind: job.type,
    description,
    ...(job.command === undefined ? {} : { command: job.command }),
    canStop,
  };
}

export function parseOmpBackgroundWorkStatus(
  text: unknown,
  { canStop }: { canStop: boolean },
): AgentBackgroundWorkInput[] | null {
  if (typeof text !== "string") return null;
  const result = statusSchema.safeParse(parseStatusJson(text));
  if (!result.success) return null;
  const supportedJobs = result.data.jobs.filter(
    (job) => job.type !== "task" && SAFE_JOB_ID_PATTERN.test(job.id),
  );
  return supportedJobs.map((job) => toBackgroundWork(job, canStop));
}

export function ompBackgroundJobKillCommand(id: string): string {
  return `/jobs kill ${id}`;
}

const KILL_OUTPUT_PATTERN =
  /^(?:(?:Cancelled|Could not cancel) background job |No running background job with id |Async background jobs are unavailable)/;

/** True for the `command_output` text OMP prints in reply to `ompBackgroundJobKillCommand`. */
export function isOmpBackgroundJobKillOutput(text: string): boolean {
  return KILL_OUTPUT_PATTERN.test(text);
}
