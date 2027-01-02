import type { OpenCodeClient } from "@opencode/client";

export interface V2Api {
  server: OpenCodeClient["server"];
  shell: Pick<OpenCodeClient["shell"], "list" | "remove">;
  session: Pick<
    OpenCodeClient["session"],
    | "create"
    | "get"
    | "update"
    | "list"
    | "active"
    | "remove"
    | "switchAgent"
    | "switchModel"
    | "environment"
    | "instructions"
    | "prompt"
    | "command"
    | "compact"
    | "interrupt"
    | "revert"
  > & {
    inbox: Pick<OpenCodeClient["session"]["inbox"], "list">;
    form: Pick<OpenCodeClient["session"]["form"], "list" | "reply" | "cancel">;
  };
  plugin: Pick<OpenCodeClient["plugin"], "list">;
  model: OpenCodeClient["model"];
  provider: Pick<OpenCodeClient["provider"], "list">;
  agent: Pick<OpenCodeClient["agent"], "list">;
  command: OpenCodeClient["command"];
  skill: OpenCodeClient["skill"];
  message: OpenCodeClient["message"];
  form: Pick<OpenCodeClient["form"], "list">;
  mcp: Pick<OpenCodeClient["mcp"], "add" | "list">;
  permission: Pick<OpenCodeClient["permission"], "list" | "reply">;
  event: OpenCodeClient["event"];
}
