import type { CommandOptions } from "./with-output.js";

/** True when `--json` or `--format json` selects JSON output. */
export function usesJsonOutput(options: Pick<CommandOptions, "json" | "format">): boolean {
  return options.json === true || options.format?.trim().toLowerCase() === "json";
}

export interface JsonLineWriter {
  push(item: unknown): void;
}

/** Writes each item as one compact JSON line (NDJSON). */
export function createJsonLineWriter(
  write: (chunk: string) => void = (chunk) => void process.stdout.write(chunk),
): JsonLineWriter {
  return {
    push(item) {
      write(`${JSON.stringify(item)}\n`);
    },
  };
}
