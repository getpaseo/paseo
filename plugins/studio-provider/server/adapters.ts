import { execCommand } from "@getpaseo/plugin/server";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";

export type StudioJsonValue =
  | string
  | number
  | boolean
  | null
  | StudioJsonValue[]
  | { [key: string]: StudioJsonValue };

export type StudioAdapterKind = "script-runner" | "http-agent";

/** One selectable studio model: a built-in adapter or a definition from studio-agents.json. */
export interface StudioAgentDefinition {
  id: string;
  label: string;
  description: string;
  adapter: StudioAdapterKind;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  endpoint?: string;
  headers?: Record<string, string>;
}

const STUDIO_AGENT_MODEL_PREFIX = "studio:";

export function encodeStudioModelId(agentId: string): string {
  return `${STUDIO_AGENT_MODEL_PREFIX}${agentId}`;
}

/** Maps each catalog model ID to the studio agent definition it represents. */
export type StudioAgentSelection = ReadonlyMap<string, StudioAgentDefinition>;

export interface StudioTurnResult {
  summary: string;
  artifacts: string[];
}

export type StudioTaskInput =
  | { type: "message"; text: string }
  | { type: "command"; name: string; arguments: string };

export interface StudioTaskContext {
  sessionId: string;
  turnId: string;
  taskId: string;
  cwd: string;
  systemPrompt?: string;
  input: StudioTaskInput;
  options: Readonly<Record<string, unknown>>;
  env: Readonly<Record<string, string>>;
  signal: AbortSignal;
  emitStatus(status: string): void;
}

export const StudioAgentDefinitionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  adapter: z.enum(["script-runner", "http-agent"]),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
  endpoint: z.string().url().optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

export const StudioAgentsFileSchema = z.object({
  agents: z.array(StudioAgentDefinitionSchema),
});

export const StudioTaskResultSchema = z.object({
  status: z.enum(["completed", "failed"]),
  summary: z.string(),
  artifacts: z.array(z.string()).optional(),
  error: z.string().optional(),
});

export type StudioTaskResult = z.infer<typeof StudioTaskResultSchema>;

const HttpResponseFileSchema = z.object({
  path: z.string().min(1),
  data: z.string(),
  encoding: z.enum(["utf8", "base64"]).optional(),
});

export const HttpResponseBodySchema = z.object({
  status: z.enum(["completed", "failed"]).optional(),
  text: z.string().optional(),
  summary: z.string().optional(),
  artifacts: z.array(z.string()).optional(),
  files: z.array(HttpResponseFileSchema).optional(),
});

export type HttpResponseBody = z.infer<typeof HttpResponseBodySchema>;
export type HttpResponseFile = z.infer<typeof HttpResponseFileSchema>;

export interface StudioTaskPayload {
  version: 1;
  sessionId: string;
  turnId: string;
  taskId: string;
  input: StudioTaskInput;
  systemPrompt: string | null;
  cwd: string;
  options: StudioJsonValue;
}

/** The JSON payload placed in `PASEO_STUDIO_TASK_JSON` and POSTed to http-agent. */
export function buildStudioTaskPayload(context: StudioTaskContext): StudioTaskPayload {
  return {
    version: 1,
    sessionId: context.sessionId,
    turnId: context.turnId,
    taskId: context.taskId,
    input: context.input,
    systemPrompt: context.systemPrompt ?? null,
    cwd: context.cwd,
    options: toJsonValue(context.options),
  };
}

export async function runScriptAgent(
  definition: StudioAgentDefinition,
  context: StudioTaskContext,
): Promise<StudioTurnResult> {
  const command = definition.command?.trim();
  if (!command) {
    throw new Error(
      `script-runner agent "${definition.id}" has no command. ` +
        "Set its command in studio-agents.json or configure agents.studio-provider.command.",
    );
  }
  const payloadJson = JSON.stringify(buildStudioTaskPayload(context));
  const result = await execCommand(command, definition.args ?? [], {
    cwd: context.cwd,
    env: {
      ...context.env,
      ...definition.env,
      PASEO_STUDIO_TASK_JSON: payloadJson,
    },
    signal: context.signal,
    timeout: definition.timeoutMs,
    shell: !definition.args,
  });
  const parsed = parseScriptOutput(result.stdout, result.stderr);
  if (parsed.status === "failed") {
    throw new Error(parsed.error ?? parsed.summary);
  }
  return { summary: parsed.summary, artifacts: parsed.artifacts ?? [] };
}

/** Reads `{ status, summary, artifacts }` from stdout (or stderr), falling back to plain text. */
export function parseScriptOutput(stdout: string, stderr: string): StudioTaskResult {
  const structured = tryParseStructuredScriptOutput(stdout.trim());
  if (structured) return structured;
  const summary = stdout.trim() || stderr.trim();
  if (!summary) {
    throw new Error("The studio script produced no output");
  }
  return { status: "completed", summary };
}

function tryParseStructuredScriptOutput(candidate: string): StudioTaskResult | null {
  if (!candidate) return null;
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(candidate);
  } catch {
    return null;
  }
  const parsed = StudioTaskResultSchema.safeParse(parsedValue);
  return parsed.success ? parsed.data : null;
}

export async function runHttpAgent(
  definition: StudioAgentDefinition,
  context: StudioTaskContext,
): Promise<StudioTurnResult> {
  const endpoint = definition.endpoint?.trim();
  if (!endpoint) {
    throw new Error(
      `http-agent "${definition.id}" has no endpoint. ` +
        "Set a URL in studio-agents.json or pass agents.studio-provider.options.endpoint.",
    );
  }
  const timeoutMs = definition.timeoutMs ?? 30_000;
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  context.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref();
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...definition.headers },
      body: JSON.stringify(buildStudioTaskPayload(context)),
      signal: controller.signal,
    });
  } catch (error) {
    if (context.signal.aborted) throw new TurnAbortedError();
    if (timedOut) {
      throw new Error(`The studio HTTP agent timed out after ${timeoutMs}ms`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    throw new Error(`The studio HTTP agent returned HTTP ${response.status}`);
  }
  const body = parseHttpResponseBody(await response.json());
  if (body.status === "failed") {
    throw new Error(body.summary ?? "The studio HTTP agent reported failure");
  }
  const files = body.files ?? [];
  const written = await writeHttpFiles(context.cwd, files);
  return {
    summary: body.text ?? body.summary ?? "",
    artifacts: [...(body.artifacts ?? []), ...written],
  };
}

export function parseHttpResponseBody(rawBody: unknown): HttpResponseBody {
  const parsed = HttpResponseBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new Error(`The studio HTTP agent returned invalid JSON: ${parsed.error.message}`);
  }
  return parsed.data;
}

export class TurnAbortedError extends Error {
  constructor() {
    super("The turn was interrupted");
    this.name = "TurnAbortedError";
  }
}

/** Writes response files into the workspace and rejects paths outside it. */
export async function writeHttpFiles(
  cwd: string,
  files: ReadonlyArray<HttpResponseFile>,
): Promise<string[]> {
  const root = resolve(cwd);
  const written: string[] = [];
  for (const file of files) {
    const target = resolveFilePath(root, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, Buffer.from(file.data, file.encoding === "base64" ? "base64" : "utf8"));
    written.push(target);
  }
  return written;
}

function resolveFilePath(root: string, requestedPath: string): string {
  const target = isAbsolute(requestedPath) ? resolve(requestedPath) : resolve(root, requestedPath);
  const relativePath = relative(root, target);
  if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath)) {
    throw new Error(`The studio HTTP agent returned an unsafe file path: ${requestedPath}`);
  }
  return target;
}

function toJsonValue(value: unknown): StudioJsonValue {
  return JSON.parse(JSON.stringify(value)) as StudioJsonValue;
}
