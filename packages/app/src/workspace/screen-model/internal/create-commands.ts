import invariant from "tiny-invariant";
import { generateDraftId } from "@/stores/draft-keys";
import { FOCUSED_PANE_PLACEMENT, paneLocalPlacement } from "@/stores/workspace-layout-store";
import { normalizeWorkspaceTabTarget } from "@/workspace-tabs/identity";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import type { NewTabSelection } from "@/workspace-tabs/new-tab";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import type { WorkspaceCommandContext, WorkspaceTabLaunchDestination } from "./host";

export interface WorkspaceCreateCommands {
  draft(input?: { paneId?: string }): void;
  terminal(input?: { paneId?: string; profile?: TerminalProfile }): void;
  /** Does nothing where the host embeds no browser. */
  browser(input?: { paneId?: string }): void;
  /** Opens `url` in a new browser tab. Does nothing where the host embeds no browser. */
  browserUrl(url: string, request?: { sourceBrowserId?: string }): void;
  launch(selection: NewTabSelection, destination: WorkspaceTabLaunchDestination): void;
}

export function createWorkspaceCreateCommands(
  context: WorkspaceCommandContext,
): WorkspaceCreateCommands {
  const { host, commands, live } = context;

  function createTerminal(input: {
    profile?: TerminalProfile;
    destination: WorkspaceTabLaunchDestination;
  }): void {
    live()?.createTerminal(input);
  }

  return {
    draft(input) {
      host.onUserAction();
      const target = normalizeWorkspaceTabTarget({ kind: "draft", draftId: generateDraftId() });
      invariant(target?.kind === "draft", "Draft tab target must be valid");
      commands.tabs.open(target, { placement: paneLocalPlacement(input?.paneId) });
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
      openTarget({ kind: "browser", browserId: host.browsers.create() });
    },
  };
}
