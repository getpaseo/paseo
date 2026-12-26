import { generateDraftId } from "@/stores/draft-keys";
import { FOCUSED_PANE_PLACEMENT, paneLocalPlacement } from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import type { NewTabSelection } from "@/workspace-tabs/new-tab";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import type {
  WorkspaceCommandContext,
  WorkspaceTabLaunchDestination,
  WorkspaceTerminalCreateRequest,
} from "./host";

export interface WorkspaceCreateCommands {
  draft(input?: { paneId?: string }): void;
  terminal(input?: { paneId?: string; profile?: TerminalProfile }): void;
  /** Whether the host embeds a browser. Every browser creation below does nothing without one. */
  isBrowserSupported(): boolean;
  browser(input?: { paneId?: string }): void;
  /** Opens `url` in a new browser tab. Does nothing where the host embeds no browser. */
  browserUrl(url: string, request?: { sourceBrowserId?: string }): void;
  launch(selection: NewTabSelection, destination: WorkspaceTabLaunchDestination): void;
}

export function createWorkspaceCreateCommands(
  context: WorkspaceCommandContext,
): WorkspaceCreateCommands {
  const { serverId, host, commands, pendingCreations } = context;

  function openTerminalTab(destination: WorkspaceTabLaunchDestination, terminalId: string): void {
    const target = { kind: "terminal", terminalId } as const;
    if (destination.kind === "replace") {
      commands.tabs.replace(destination.tabId, target);
      return;
    }
    commands.tabs.open(target, { placement: paneLocalPlacement(destination.paneId) });
  }

  function createTerminal({ profile, destination }: WorkspaceTerminalCreateRequest): void {
    // COMPAT(terminalCreateWithId): added in v0.23.0, remove fallback after 2027-06-26 once all hosts support it.
    if (host.terminals.supportsClientId(serverId)) {
      const terminalId = pendingCreations.start({
        ...(profile ? { profile } : {}),
        useClientId: true,
        onCreated() {},
        onFailed() {},
      });
      if (terminalId) {
        openTerminalTab(destination, terminalId);
      }
      return;
    }

    pendingCreations.start({
      ...(profile ? { profile } : {}),
      useClientId: false,
      onCreated(terminalId) {
        openTerminalTab(destination, terminalId);
      },
      // Legacy hosts open the tab only once they answer, so there is no tab to show a failure in.
      onFailed(failure, failedId) {
        host.terminals.notify(failure);
        pendingCreations.cancel(failedId);
      },
    });
  }

  return {
    isBrowserSupported: () => host.browsers.isSupported(),
    draft(input) {
      host.onUserAction();
      commands.tabs.open(
        { kind: "draft", draftId: generateDraftId() },
        { placement: paneLocalPlacement(input?.paneId) },
      );
    },
    terminal(input) {
      host.onUserAction();
      createTerminal({
        ...(input?.profile ? { profile: input.profile } : {}),
        destination: input?.paneId ? { kind: "open", paneId: input.paneId } : { kind: "open" },
      });
    },
    browser(input) {
      if (!host.browsers.isSupported()) {
        return;
      }
      host.onUserAction();
      const browserId = host.browsers.create();
      commands.tabs.open(
        { kind: "browser", browserId },
        { placement: paneLocalPlacement(input?.paneId) },
      );
    },
    browserUrl(url, request) {
      if (!host.browsers.isSupported()) {
        return;
      }
      const browserId = host.browsers.create({
        url,
        ...(request?.sourceBrowserId ? { sourceBrowserId: request.sourceBrowserId } : {}),
      });
      commands.tabs.open({ kind: "browser", browserId }, { placement: FOCUSED_PANE_PLACEMENT });
    },
    launch(selection, destination) {
      function openTarget(target: WorkspaceTab["target"]): void {
        if (destination.kind === "replace") {
          commands.tabs.replace(destination.tabId, target);
          return;
        }
        commands.tabs.create(target, { placement: paneLocalPlacement(destination.paneId) });
      }
      if (selection.kind === "target") {
        openTarget(selection.target);
        return;
      }
      if (selection.kind === "agent") {
        openTarget({ kind: "draft", draftId: generateDraftId() });
        return;
      }
      if (selection.kind === "terminal") {
        createTerminal({
          ...(selection.profile ? { profile: selection.profile } : {}),
          destination,
        });
        return;
      }
      if (!host.browsers.isSupported()) {
        return;
      }
      openTarget({ kind: "browser", browserId: host.browsers.create() });
    },
  };
}
