import { buildProviderCommand } from "@/utils/provider-command-templates";
import type { WorkspaceCommandContext, WorkspaceCopyOutcome, WorkspaceCopySubject } from "./host";

export interface WorkspaceCopyCommands {
  agentId(agentId: string): Promise<void>;
  terminalId(terminalId: string): Promise<void>;
  resumeCommand(agentId: string): Promise<void>;
  sessionFile(agentId: string): Promise<void>;
  workspacePath(): Promise<void>;
  branchName(): Promise<void>;
}

export function createWorkspaceCopyCommands({
  serverId,
  host,
  live,
}: WorkspaceCommandContext): WorkspaceCopyCommands {
  async function copyText(text: string, subject: WorkspaceCopySubject): Promise<void> {
    try {
      await host.clipboard.copy(text);
      host.reportCopy({ kind: "copied", subject });
    } catch {
      host.reportCopy({ kind: "failed" });
    }
  }

  function reportUnavailable(
    subject: Extract<WorkspaceCopyOutcome, { kind: "unavailable" }>["subject"],
  ): void {
    host.reportCopy({ kind: "unavailable", subject });
  }

  return {
    async agentId(agentId) {
      if (!agentId) {
        return;
      }
      await copyText(agentId, "agentId");
    },
    async terminalId(terminalId) {
      if (!terminalId) {
        return;
      }
      await copyText(terminalId, "terminalId");
    },
    async resumeCommand(agentId) {
      if (!agentId) {
        return;
      }
      const source = host.agents.resumeSource(serverId, agentId);
      if (!source) {
        reportUnavailable("resumeSession");
        return;
      }
      const command = buildProviderCommand({
        provider: source.provider,
        id: "resume",
        sessionId: source.sessionId,
        providers: live()?.providers,
      });
      if (!command) {
        reportUnavailable("resumeCommand");
        return;
      }
      await copyText(command, "resumeCommand");
    },
    async sessionFile(agentId) {
      if (!agentId) {
        return;
      }
      let path: string | null;
      try {
        path = await host.agents.sessionFile(serverId, agentId);
      } catch {
        host.reportCopy({ kind: "failed" });
        return;
      }
      if (!path) {
        reportUnavailable("sessionFile");
        return;
      }
      await copyText(path, "sessionFile");
    },
    async workspacePath() {
      const directory = live()?.directory;
      if (!directory) {
        reportUnavailable("workspacePath");
        return;
      }
      await copyText(directory, "workspacePath");
    },
    async branchName() {
      const branchName = live()?.branchName;
      if (!branchName) {
        reportUnavailable("branchName");
        return;
      }
      await copyText(branchName, "branchName");
    },
  };
}
