import { z } from "zod";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractTextFromToolResult } from "../../tool-call-mapper.js";
import type { PiExtension, PiExtensionToolCall, PiExtensionToolMapping } from "../contract.js";
import type { ProviderSubagentStatus } from "../../../../provider-subagents/store.js";

const Args = z
  .object({
    agent: z.string().trim().min(1).optional(),
    task: z.string().trim().min(1).optional(),
    workflowScript: z.string().trim().min(1).optional(),
    workflow: z.string().trim().min(1).optional(),
    async: z.boolean().optional(),
    action: z.unknown().optional(),
    message: z.string().optional(),
  })
  .passthrough();
function spawnTarget(args: z.infer<typeof Args>) {
  if (args.action !== undefined) return undefined;
  if (args.async === false && (args.workflowScript || args.workflow)) {
    return { agent: "workflow", task: args.workflow ?? "Workflow", workflow: true };
  }
  if (!args.agent || !args.task) return undefined;
  return { agent: args.agent, task: args.task, workflow: false };
}

const Row = z
  .object({
    index: z.number().int().nonnegative().optional(),
    agent: z.string().trim().min(1),
    interrupted: z.boolean().optional(),
    detached: z.boolean().optional(),
    exitCode: z.number().optional(),
    success: z.boolean().optional(),
    sessionFile: z.string().trim().min(1).optional(),
  })
  .passthrough();

function resultStatus(
  row: z.infer<typeof Row>,
  { workflow, failed }: { workflow: boolean; failed: boolean },
) {
  if (workflow && row.detached) return "running";
  if (workflow && row.interrupted) return "canceled";
  if (!workflow && failed) return "failed";
  return (row.success ?? row.exitCode === 0) ? "completed" : "failed";
}

const Completion = z
  .object({ runId: z.string().trim().min(1), results: z.array(Row) })
  .passthrough();
const Details = z
  .object({
    mode: z.string(),
    runId: z.string().optional(),
    asyncId: z.string().optional(),
    asyncDir: z.string().trim().min(1).optional(),
    results: z.array(Row),
    completions: z.array(Completion).optional(),
  })
  .passthrough();
const AsyncStatus = z
  .object({
    state: z.string(),
    steps: z.array(
      z
        .object({
          agent: z.string().trim().min(1),
          status: z.string().optional(),
          label: z.string().optional().catch(undefined),
          sessionFile: z.string().trim().min(1).optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

function asyncChildStatus(runState: string, stepStatus?: string) {
  if (!["complete", "failed", "stopped"].includes(runState)) return "running";
  if (runState === "stopped" || stepStatus === "stopped") return "canceled";
  if (runState === "failed" || stepStatus === "failed" || stepStatus === "error") return "failed";
  return "completed";
}

/** Launch arguments take many shapes; the result is what says a workflow went to the background. */
const LaunchName = z.string().trim().min(1).optional().catch(undefined);
const WorkflowLaunchArgs = z
  .object({
    action: z.undefined().optional(),
    label: LaunchName,
    options: z.object({ label: LaunchName }).passthrough().optional().catch(undefined),
    workflow: LaunchName,
    name: LaunchName,
  })
  .passthrough();

/** How a workflow run or one of its steps ended; `undefined` while it can still change. */
function workflowOutcome(state?: string): ProviderSubagentStatus | undefined {
  if (state === "complete" || state === "completed") return "completed";
  if (state === "failed" || state === "partial" || state === "rejected") return "failed";
  return state === "stopped" ? "canceled" : undefined;
}

/**
 * One row per step. Steps are only appended, so the index is a stable identity, and the first
 * step takes over the launch row, as in a blocking workflow.
 */
function workflowRows(
  owner: string,
  description: string,
  status?: z.infer<typeof AsyncStatus>,
  noticed?: ProviderSubagentStatus,
) {
  const runOutcome = workflowOutcome(status?.state) ?? noticed;
  const base = { type: "upsert" as const, toolCallId: owner };
  if (!status?.steps.length) {
    const row = { ...base, id: owner, title: "workflow", description };
    return [{ row: { ...row, status: runOutcome ?? "running" }, file: undefined }];
  }
  return status.steps.map((step, index) => ({
    row: {
      ...base,
      id: index === 0 ? owner : `${owner}:${index}`,
      title: step.agent,
      description: step.label,
      status: workflowOutcome(step.status) ?? runOutcome ?? "running",
    },
    file: step.sessionFile,
  }));
}

/** A row as last sent to the client. */
type WorkflowRow = ReturnType<typeof workflowRows>[number]["row"];

/** The `subagent-notify` header; a grouped notice reports every run as completed. */
function noticeStatus(header: string) {
  if (/^Background tasks completed \(\d+\):/.test(header)) return "completed";
  const outcome = header.match(
    /^(?:Background task|Detached foreground task) (completed|failed|stopped): \*\*/,
  )?.[1];
  if (outcome === "stopped") return "canceled";
  return outcome as "completed" | "failed" | undefined;
}

export const piSubagents: PiExtension = {
  id: "pi-subagents",
  createSession: () => {
    const callsByRun = new Map<string, string>();
    const readSessions = new Set<string>();
    // Pi resumes append to the source transcript, but each attempt has its own timeline reader.
    const rememberSession = (id: string, file: string) => {
      const key = JSON.stringify([id, file]);
      if (readSessions.has(key)) return false;
      readSessions.add(key);
      return true;
    };
    /** Keyed by async directory, which both status.json and the completion notice carry. */
    const asyncRuns = new Map<
      string,
      {
        owner: string;
        polling: boolean;
        workflow?: { description: string; reported: Map<string, WorkflowRow> };
      }
    >();
    const readStatus = (dir: string) => {
      try {
        return AsyncStatus.safeParse(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")));
      } catch {
        return undefined;
      }
    };
    const collectWorkflowRows = (rows: ReturnType<typeof workflowRows>) => {
      const childSessions: NonNullable<PiExtensionToolMapping["childSessions"]> = [];
      for (const { row, file } of rows) {
        if (file && rememberSession(row.id, file)) childSessions.push({ id: row.id, file });
      }
      return { subagents: rows.map(({ row }) => row), childSessions };
    };
    const mapNoticedRun = (dir: string, status: ProviderSubagentStatus) => {
      const run = asyncRuns.get(dir);
      if (!run) return { sessionOwner: undefined, subagents: [], childSessions: [] };
      const { owner, workflow } = run;
      if (!workflow) {
        const subagents = [{ type: "upsert" as const, id: owner, status }];
        return { sessionOwner: owner, subagents, childSessions: [] };
      }
      // The header reports the whole run; status.json has how each step ended.
      const current = readStatus(dir)?.data;
      if (!current && workflow.reported.size) {
        // Without it, close the rows still open and leave what they are called alone.
        const subagents = [...workflow.reported.values()].flatMap((row) =>
          row.status === "running" ? [{ type: "upsert" as const, id: row.id, status }] : [],
        );
        return { sessionOwner: undefined, subagents, childSessions: [] };
      }
      const rows = workflowRows(owner, workflow.description, current, status);
      return { sessionOwner: undefined, ...collectWorkflowRows(rows) };
    };
    const rememberAsyncRun = (details: z.infer<typeof Details>, call: PiExtensionToolCall) => {
      if (details.asyncDir && call.status !== "failed") {
        asyncRuns.set(details.asyncDir, { owner: call.callId, polling: true });
      }
    };
    const collectRows = (
      owner: string,
      rows: z.infer<typeof Row>[],
      description?: string,
      { failed = false, workflow = false } = {},
    ) => {
      const subagents: NonNullable<PiExtensionToolMapping["subagents"]> = [];
      const childSessions: NonNullable<PiExtensionToolMapping["childSessions"]> = [];
      for (const [index, row] of rows.entries()) {
        // A workflow flattens independent runs whose local indices can all start at zero.
        const position = workflow ? index : (row.index ?? index);
        const id = rows.length === 1 || (workflow && index === 0) ? owner : `${owner}:${position}`;
        subagents.push({
          type: "upsert",
          id,
          title: row.agent,
          description,
          toolCallId: owner,
          status: resultStatus(row, { workflow, failed }),
        });
        if (row.sessionFile && rememberSession(id, row.sessionFile)) {
          childSessions.push({ id, file: row.sessionFile });
        }
      }
      return { subagents, childSessions };
    };
    const mapWait = (call: PiExtensionToolCall) => {
      if (call.status === "running") return undefined;
      const details = Details.safeParse(
        typeof call.result === "object" ? call.result?.details : null,
      );
      if (!details.success || !details.data.completions) return undefined;
      const subagents: NonNullable<PiExtensionToolMapping["subagents"]> = [];
      const childSessions: NonNullable<PiExtensionToolMapping["childSessions"]> = [];
      for (const completion of details.data.completions) {
        const owner = callsByRun.get(completion.runId);
        if (!owner) continue;
        const mapped = collectRows(owner, completion.results);
        subagents.push(...mapped.subagents);
        childSessions.push(...mapped.childSessions);
      }
      return subagents.length ? { subagents, childSessions } : undefined;
    };
    const mapResume = (call: PiExtensionToolCall, description?: string) => {
      // A resume can reject or only reattach to existing work. Declare a new attempt only once
      // Pi confirms it launched an async single run; its new directory owns all later signals.
      if (call.status !== "completed") return undefined;
      const details = Details.safeParse(
        typeof call.result === "object" ? call.result?.details : null,
      );
      if (
        !details.success ||
        details.data.mode !== "single" ||
        !details.data.asyncId ||
        !details.data.asyncDir ||
        details.data.results.length !== 0
      )
        return undefined;
      callsByRun.set(details.data.runId ?? details.data.asyncId, call.callId);
      rememberAsyncRun(details.data, call);
      return {
        subagents: [
          {
            type: "upsert" as const,
            id: call.callId,
            title: "Subagent",
            description,
            toolCallId: call.callId,
            status: "running" as const,
          },
        ],
      };
    };
    const mapBackgroundWorkflow = (call: PiExtensionToolCall) => {
      if (call.status !== "completed") return undefined;
      const details = Details.safeParse(
        typeof call.result === "object" ? call.result?.details : null,
      );
      if (!details.success || details.data.mode !== "workflow" || !details.data.asyncDir)
        return undefined;
      const args = WorkflowLaunchArgs.safeParse(call.args);
      if (!args.success) return undefined;
      const { label, options, workflow, name } = args.data;
      const description = label ?? options?.label ?? workflow ?? name ?? "Workflow";
      const owner = call.callId;
      const reported = new Map<string, WorkflowRow>();
      asyncRuns.set(details.data.asyncDir, {
        owner,
        polling: true,
        workflow: { description, reported },
      });
      // A replay never polls, so a row it reported as running would stay that way. Report what has
      // ended and leave the rest to poll().
      let rows = workflowRows(owner, description, readStatus(details.data.asyncDir)?.data).filter(
        ({ row }) => row.status !== "running",
      );
      // A nested call is live only, and the host learns which card covers it from a row sent now.
      if (!rows.length && call.rowCallId && call.rowCallId !== owner)
        rows = workflowRows(owner, description);
      for (const { row } of rows) reported.set(row.id, row);
      const detail = {
        type: "sub_agent" as const,
        subAgentType: "workflow",
        description,
        // COMPAT(subagent-log): remove after 2027-04-30.
        log: "",
      };
      return { detail, ...collectWorkflowRows(rows) };
    };
    const mapSpawn = (call: PiExtensionToolCall) => {
      const background = mapBackgroundWorkflow(call);
      if (background) return background;
      const args = Args.safeParse(call.args);
      if (!args.success) return undefined;
      if (args.data.action === "resume")
        return mapResume(call, args.data.message ?? args.data.task);
      const target = spawnTarget(args.data);
      if (!target) return undefined;
      const { agent, task, workflow } = target;
      const detail = {
        type: "sub_agent" as const,
        subAgentType: agent,
        description: task,
        // COMPAT(subagent-log): remove after 2027-04-30.
        log: "",
      };
      const base = {
        type: "upsert" as const,
        id: call.callId,
        title: agent,
        description: task,
        toolCallId: call.callId,
      };
      if (call.status === "running")
        return { detail, subagents: [{ ...base, status: "running" as const }] };
      const details = Details.safeParse(
        typeof call.result === "object" ? call.result?.details : null,
      );
      if (!details.success || details.data.mode === "management")
        return call.status === "failed"
          ? { detail, subagents: [{ ...base, status: "failed" as const }] }
          : { detail };
      if (details.data.runId) callsByRun.set(details.data.runId, call.callId);
      if (details.data.results.length === 0 && (details.data.asyncId || args.data.async)) {
        rememberAsyncRun(details.data, call);
        return {
          detail,
          subagents: [
            {
              ...base,
              status: call.status === "failed" ? ("failed" as const) : ("running" as const),
            },
          ],
        };
      }
      if (details.data.results.length === 0 && (workflow || call.status === "failed"))
        return { detail, subagents: [{ ...base, status: call.status }] };
      return {
        detail,
        ...collectRows(call.callId, details.data.results, task, {
          failed: call.status === "failed",
          workflow,
        }),
      };
    };
    return {
      mapToolCall(call) {
        if (call.toolName === "bg_wait") return mapWait(call);
        if (call.toolName === "subagent") return mapSpawn(call);
        // pi-subagents 0.91 moved workflow scripts to a tool of their own.
        if (call.toolName === "subagent_workflow") return mapBackgroundWorkflow(call);
        return undefined;
      },
      // The notice is the only completion Pi persists, so replay settles async runs from it.
      mapCustomMessage(message) {
        if (message.customType !== "subagent-notify") return undefined;
        const text =
          typeof message.content === "string"
            ? message.content
            : extractTextFromToolResult({ content: message.content });
        const lines = text?.split("\n") ?? [];
        const status = noticeStatus(lines[0] ?? "");
        if (!status) return undefined;
        const subagents: NonNullable<PiExtensionToolMapping["subagents"]> = [];
        const childSessions: NonNullable<PiExtensionToolMapping["childSessions"]> = [];
        // Each run's session line follows its async directory line; earlier lines are child output.
        let owner: string | undefined;
        for (const line of lines) {
          const dir = line.match(/^Retention-managed async directory: (.+)$/)?.[1];
          if (dir) {
            const noticed = mapNoticedRun(dir, status);
            // A workflow takes no session line: status.json names each step's own.
            owner = noticed.sessionOwner;
            subagents.push(...noticed.subagents);
            childSessions.push(...noticed.childSessions);
            continue;
          }
          const file = owner ? line.match(/^Session file: (.+)$/)?.[1] : undefined;
          if (!owner || !file) continue;
          if (rememberSession(owner, file)) {
            childSessions.push({ id: owner, file });
          }
          owner = undefined;
        }
        return subagents.length ? { subagents, childSessions } : undefined;
      },
      poll() {
        const subagents: NonNullable<PiExtensionToolMapping["subagents"]> = [];
        const childSessions: NonNullable<PiExtensionToolMapping["childSessions"]> = [];
        for (const [dir, run] of asyncRuns) {
          if (!run.polling) continue;
          const parsed = readStatus(dir);
          if (!parsed?.success) continue;
          if (run.workflow) {
            const { description, reported } = run.workflow;
            const mapped = collectWorkflowRows(workflowRows(run.owner, description, parsed.data));
            // Every step is read again on each tick, so send only the rows that changed.
            for (const row of mapped.subagents) {
              if (JSON.stringify(reported.get(row.id)) === JSON.stringify(row)) continue;
              reported.set(row.id, row);
              subagents.push(row);
            }
            childSessions.push(...mapped.childSessions);
            run.polling = !workflowOutcome(parsed.data.state);
            continue;
          }
          const terminal = ["complete", "failed", "stopped"].includes(parsed.data.state);
          for (const [index, step] of parsed.data.steps.entries()) {
            const id = parsed.data.steps.length === 1 ? run.owner : `${run.owner}:${index}`;
            const status = asyncChildStatus(parsed.data.state, step.status);
            subagents.push({ type: "upsert", id, title: step.agent, status });
            if (step.sessionFile && rememberSession(id, step.sessionFile)) {
              childSessions.push({ id, file: step.sessionFile });
            }
          }
          if (terminal) {
            if (parsed.data.steps.length === 0) {
              subagents.push({
                type: "upsert",
                id: run.owner,
                status: parsed.data.state === "complete" ? "completed" : "failed",
              });
            }
            run.polling = false;
          }
        }
        return subagents.length || childSessions.length ? { subagents, childSessions } : undefined;
      },
    };
  },
};
