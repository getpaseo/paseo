import { buildProviderCommand } from "@/utils/provider-command-templates";
import type { WorkspaceCommandContext, WorkspaceMessageKey } from "./host";

export interface WorkspaceCopyCommands {
  agentId(agentId: string): Promise<void>;
  terminalId(terminalId: string): Promise<void>;
  resumeCommand(agentId: string): Promise<void>;
  workspacePath(): Promise<void>;
  branchName(): Promise<void>;
}

export function createWorkspaceCopyCommands({
  host,
  live,
}: WorkspaceCommandContext): WorkspaceCopyCommands {
  async function copyText(text: string, copiedMessage: WorkspaceMessageKey): Promise<void> {
    try {
      await host.clipboard.copy(text);
      host.notify.copied(host.translate(copiedMessage));
    } catch {
      host.notify.error(host.translate("workspace.tabs.toasts.copyFailed"));
    }
  }

  function reportUnavailable(message: WorkspaceMessageKey): void {
    host.notify.error(host.translate(message));
  }

  return {
    async agentId(agentId) {
      if (!agentId) {
        return;
      }
      await copyText(agentId, "workspace.tabs.toasts.agentIdCopiedLabel");
    },
    async terminalId(terminalId) {
      if (!terminalId) {
        return;
      }
      await copyText(terminalId, "workspace.tabs.toasts.terminalIdCopiedLabel");
    },
    async resumeCommand(agentId) {
      if (!agentId) {
        return;
      }
      const source = host.agents.resumeSource(agentId);
      if (!source) {
        reportUnavailable("workspace.tabs.toasts.resumeIdUnavailable");
        return;
      }
      const command = buildProviderCommand({
        provider: source.provider,
        id: "resume",
        sessionId: source.sessionId,
        providers: live()?.providers,
      });
      if (!command) {
        reportUnavailable("workspace.tabs.toasts.resumeCommandUnavailable");
        return;
      }
      await copyText(command, "workspace.tabs.toasts.resumeCommandCopiedLabel");
    },
    async workspacePath() {
      const directory = live()?.directory;
      if (!directory) {
        reportUnavailable("workspace.header.toasts.workspacePathUnavailable");
        return;
      }
      await copyText(directory, "workspace.header.toasts.workspacePathCopiedLabel");
    },
    async branchName() {
      const branchName = live()?.branchName;
      if (!branchName) {
        reportUnavailable("workspace.header.toasts.branchNameUnavailable");
        return;
      }
      await copyText(branchName, "workspace.header.toasts.branchNameCopiedLabel");
    },
  };
}
