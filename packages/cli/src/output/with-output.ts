/**
 * Command wrapper for automatic output rendering.
 *
 * Wraps command handlers to automatically render results and handle errors.
 */

import type { Command } from "commander";
import type { AnyCommandResult, CommandError, OutputOptions } from "./types.js";
import {
  renderAsync,
  renderErrorAsync,
  toCommandError,
  defaultOutputOptions,
} from "./render-async.js";
import { withGlobalOptions } from "../utils/command-options.js";

/** Options that include output settings from global options */
export interface CommandOptions extends Partial<OutputOptions> {
  daemonTarget: import("../utils/daemon-target.js").DaemonTarget;
  home?: string;
  /** Daemon host target from --host option */
  host?: string;
  /** JSON output flag from --json option */
  json?: boolean;
  [key: string]: unknown;
}

function normalizeFormat(raw: unknown): OutputOptions["format"] {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";

  // Common user expectation: "cli" means "table/human"
  if (value === "cli") return "table";

  if (value === "table" || value === "json" || value === "yaml") return value;

  const error: CommandError = {
    code: "INVALID_FORMAT",
    message: `Unsupported output format: ${String(raw)}`,
    details: "Supported formats: table, json, yaml",
  };
  throw error;
}

/** Extract output options from command options */
export function extractOutputOptions(options: Partial<CommandOptions>): OutputOptions {
  const hasStructuredOutputSchema =
    typeof options.outputSchema === "string" && options.outputSchema.trim().length > 0;

  if (hasStructuredOutputSchema) {
    return {
      format: "json",
      quiet: false,
      noHeaders: options.headers === false,
      noColor: options.color === false,
    };
  }

  return {
    format: options.json ? "json" : normalizeFormat(options.format ?? defaultOutputOptions.format),
    quiet: options.quiet ?? defaultOutputOptions.quiet,
    noHeaders: options.headers === false, // Commander uses --no-headers -> headers: false
    noColor: options.color === false, // Commander uses --no-color -> color: false
  };
}

export function isHumanOutput(options: Partial<CommandOptions>): boolean {
  const { format, quiet } = extractOutputOptions(options);
  return format === "table" && !quiet;
}

/**
 * Wrap a command handler to automatically render output.
 *
 * The wrapped handler should return a CommandResult. The wrapper will:
 * 1. Call the handler
 * 2. Render the result using the appropriate format
 * 3. Write to stdout
 * 4. Handle errors by rendering to stderr and exiting with code 1
 *
 * @example
 * ```typescript
 * program
 *   .command('list')
 *   .action(withOutput(async (options) => {
 *     const data = await fetchData()
 *     return { type: 'list', data, schema }
 *   }))
 * ```
 */
export function withOutput<T, Args extends unknown[]>(
  handler: (...args: [...Args, CommandOptions, Command]) => Promise<AnyCommandResult<T>>,
): (...args: [...Args, CommandOptions, Command]) => Promise<void> {
  return withGlobalOptions(async (...args) => {
    const options = args[args.length - 2] as CommandOptions;
    const outputOptions = extractOutputOptions(options);

    try {
      const result = await handler(...args);
      const output = await renderAsync(result, outputOptions);

      if (output) {
        process.stdout.write(output + "\n");
      }
    } catch (error) {
      const commandError = toCommandError(error);
      const errorOutput = await renderErrorAsync(commandError, outputOptions);
      process.stderr.write(errorOutput + "\n");
      process.exit(1);
    }
  });
}

/**
 * Helper to create output options from partial input.
 * Useful for testing or manual rendering.
 */
export function createOutputOptions(partial: Partial<OutputOptions> = {}): OutputOptions {
  return { ...defaultOutputOptions, ...partial };
}
