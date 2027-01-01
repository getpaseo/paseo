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

function buildDenyFields(options: PermitDenyOptions) {
  return {
    ...(options.message ? { message: options.message } : {}),
    ...(options.interrupt ? { interrupt: true } : {}),
  };
}

export function createDenyCommand(connect?: PermitClientConnector) {
  return createPermissionResponseCommand<PermitDenyOptions>({
    action: "deny",
    prepareFields: buildDenyFields,
    connect,
  });
}

export const runDenyCommand = createDenyCommand();
