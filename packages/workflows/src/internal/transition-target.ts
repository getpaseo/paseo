import type { FinishStatus, FinishTargetIR, TransitionTargetIR } from "../ir.js";
import type { ExprNode } from "./expression.js";

/**
 * The one reading of a transition target. The YAML compiler, the DSL and IR validation all come
 * through here. Each supplies where a refusal points and how an authored output becomes an
 * expression.
 */

export const FINISH_STATUSES: readonly FinishStatus[] = ["success", "failed", "skipped"];

export const FINISH_USAGE = 'finish: success | failed | skipped (or the shorthand "success")';

export interface TargetReader {
  /** Throws. `field` is the offending key inside the target, or `""` for the target itself. */
  readonly refuse: (field: string, message: string) => never;
  readonly output: (value: unknown, name: string) => ExprNode;
}

const FINISH_KEYS = new Set(["finish", "outcome", "reason", "outputs"]);

function isFinishStatus(value: unknown): value is FinishStatus {
  return FINISH_STATUSES.includes(value as FinishStatus);
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A string is a finish shorthand when it names a finish status, otherwise a step. */
export function readTransitionTarget(raw: unknown, reader: TargetReader): TransitionTargetIR {
  if (typeof raw === "string") {
    if (isFinishStatus(raw)) {
      return { finish: raw };
    }
    return { next: raw };
  }
  if (!isMapping(raw)) {
    return reader.refuse("", "a transition target is a step name or a mapping");
  }
  if (raw["terminal"] !== undefined) {
    return reader.refuse("terminal", `"terminal" was removed; use ${FINISH_USAGE}`);
  }
  if (raw["finish"] !== undefined) {
    return readFinishTarget(raw, reader);
  }
  const next = raw["next"];
  if (typeof next !== "string" || next.length === 0) {
    return reader.refuse("", 'a transition target requires "next" or "finish"');
  }
  const extra = Object.keys(raw).find((key) => key !== "next");
  if (extra !== undefined) {
    return reader.refuse(extra, `"${extra}" does not apply to a "next" target`);
  }
  return { next };
}

export function readFinishTarget(
  raw: Record<string, unknown>,
  reader: TargetReader,
): FinishTargetIR {
  const status = raw["finish"];
  if (!isFinishStatus(status)) {
    return reader.refuse(
      "finish",
      `invalid finish status "${String(status)}"; use ${FINISH_USAGE}`,
    );
  }
  const extra = Object.keys(raw).find((key) => !FINISH_KEYS.has(key));
  if (extra !== undefined) {
    return reader.refuse(extra, `"${extra}" does not apply to a "finish" target`);
  }
  const reason = readReason(raw["reason"], reader);
  if (status === "failed") {
    const refused = ["outcome", "outputs"].find((key) => raw[key] !== undefined);
    if (refused !== undefined) {
      return reader.refuse(refused, `"${refused}" does not apply to finish: failed`);
    }
    return { finish: status, ...reason };
  }
  return {
    finish: status,
    ...readOutcome(raw["outcome"], reader),
    ...reason,
    ...readOutputs(raw["outputs"], reader),
  };
}

function readOutcome(value: unknown, reader: TargetReader): { readonly outcome?: string } {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "string" || value.length === 0) {
    return reader.refuse("outcome", "outcome must be a non-empty string");
  }
  if (value.includes("{{")) {
    return reader.refuse("outcome", "outcome must be a literal string, not an expression");
  }
  if (value === "*") {
    return reader.refuse("outcome", '"*" is the catch-all route and cannot be an outcome');
  }
  return { outcome: value };
}

function readReason(value: unknown, reader: TargetReader): { readonly reason?: string } {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "string" || value.length === 0) {
    return reader.refuse("reason", "reason must be a non-empty string");
  }
  return { reason: value };
}

function readOutputs(
  value: unknown,
  reader: TargetReader,
): { readonly outputs?: Readonly<Record<string, ExprNode>> } {
  if (value === undefined) {
    return {};
  }
  if (!isMapping(value)) {
    return reader.refuse("outputs", "outputs must be a mapping");
  }
  return {
    outputs: Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, reader.output(item, name)]),
    ),
  };
}
