import type { AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import { connectToDaemon } from "../../utils/client.js";
import {
  createPermissionResponseCommand,
  type PermitClientConnector,
  type PermitResponseOptions,
  type PermitResponseResult,
} from "./respond.js";

export type PermitDenyResult = PermitResponseResult;

export interface PermitDenyOptions extends PermitResponseOptions {
  message?: string;
  interrupt?: boolean;
}

function buildDenyResponse(options: PermitDenyOptions): AgentPermissionResponse {
  return {
    behavior: "deny",
    ...(options.message ? { message: options.message } : {}),
    ...(options.interrupt ? { interrupt: true } : {}),
  };
}

export function createDenyCommand(connect: PermitClientConnector = connectToDaemon) {
  return createPermissionResponseCommand<PermitDenyOptions>({
    action: "deny",
    result: "denied",
    prepareResponse: buildDenyResponse,
    connect,
  });
}

export const runDenyCommand = createDenyCommand();
