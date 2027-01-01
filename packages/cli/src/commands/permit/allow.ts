import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { connectToDaemon } from "../../utils/client.js";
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

function buildAllowResponse(options: PermitAllowOptions): AgentPermissionResponse {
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

  return {
    behavior: "allow",
    ...(updatedInput ? { updatedInput } : {}),
  };
}

export function createAllowCommand(connect: PermitClientConnector = connectToDaemon) {
  return createPermissionResponseCommand<PermitAllowOptions>({
    action: "allow",
    result: "allowed",
    prepareResponse: buildAllowResponse,
    connect,
  });
}

export const runAllowCommand = createAllowCommand();
