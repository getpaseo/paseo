import type { CommandError } from "../../output/index.js";
import {
  createPermissionResponseCommand,
  type PermitClientConnector,
  type PermitResponseOptions,
  type PermitResponseResult,
} from "./respond.js";

export type PermitAllowResult = PermitResponseResult;

export interface PermitAllowOptions extends PermitResponseOptions {
  input?: string;
}

function buildAllowFields(options: PermitAllowOptions) {
  let updatedInput: Record<string, unknown> | undefined;
  if (options.input) {
    try {
      updatedInput = JSON.parse(options.input);
    } catch (err) {
      const error: CommandError = {
        code: "INVALID_JSON",
        message: `Invalid JSON for --input: ${err instanceof Error ? err.message : String(err)}`,
        details: 'Provide valid JSON, e.g., --input \'{"key": "value"}\'',
      };
      throw error;
    }
  }

  return updatedInput ? { updatedInput } : {};
}

export function createAllowCommand(connect?: PermitClientConnector) {
  return createPermissionResponseCommand<PermitAllowOptions>({
    action: "allow",
    prepareFields: buildAllowFields,
    connect,
  });
}

export const runAllowCommand = createAllowCommand();
