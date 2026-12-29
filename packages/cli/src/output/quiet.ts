/**
 * Quiet renderer for CLI output.
 *
 * Outputs only ID fields, one per line. Useful for scripting and pipelines.
 */

import type { AnyCommandResult, OutputOptions } from "./types.js";

/** Render command result in quiet mode (IDs only) */
export function renderQuiet<T>(result: AnyCommandResult<T>, _options: OutputOptions): string {
  const { idField } = result.schema;
  const items = result.type === "single" ? [result.data] : result.data;
  return items
    .map((item) => (typeof idField === "function" ? idField(item) : String(item[idField])))
    .filter((id) => id !== null)
    .join("\n");
}
