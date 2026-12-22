import React, { act, type ReactNode } from "react";
import {
  useWorkspaceSwitchControllerForTest,
  WorkspaceSwitchProvider,
} from "@/mobile-panels/switch-cover";
import type { WorkspaceSwitchController } from "@/mobile-panels/workspace-switch";
import type { WorkspaceRef } from "@/workspace/ref";

// For component tests of what a mounting workspace does while a switch into it is in flight.

const noop = () => {};
const OVERRIDES = { prepare: () => noop, navigate: noop };

/** Switches into `workspace` the way navigation does. Render the subject under `Provider`. */
export function createSwitchDriver(workspace: WorkspaceRef) {
  let controller: WorkspaceSwitchController | null = null;
  function Probe() {
    controller = useWorkspaceSwitchControllerForTest();
    return null;
  }
  function mounted(): WorkspaceSwitchController {
    if (!controller) throw new Error("render the driver's Provider first");
    return controller;
  }
  return {
    Provider({ children }: { children?: ReactNode }) {
      return (
        <WorkspaceSwitchProvider overrides={OVERRIDES} bindNavigation={false}>
          <Probe />
          {children}
        </WorkspaceSwitchProvider>
      );
    },
    begin: () => act(async () => mounted().begin(workspace, noop)),
    /** The destination lays out and shows its chat, which ends the switch. */
    reveal: () =>
      act(async () => {
        const opening = mounted().getOpeningDestination(workspace.serverId, workspace.workspaceId);
        if (!opening) throw new Error("no switch is in flight");
        // The switch ends some time after the reveal, once that frame has painted.
        const ended = new Promise<void>((resolve) => {
          const stop = mounted().subscribeActivity(() => {
            if (mounted().isActive()) return;
            stop();
            resolve();
          });
        });
        opening.laidOut();
        opening.present({ kind: "fallthrough", view: "chat" });
        await ended;
      }),
    cancel: () => act(async () => mounted().cancel()),
  };
}
