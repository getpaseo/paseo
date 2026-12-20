import { act, useLayoutEffect, type ReactNode } from "react";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useWorkspaceSwitchControllerForTest, WorkspaceSwitchProvider } from "./switch-cover";
import type { WorkspaceSwitchController } from "./workspace-switch";

const OVERRIDES = { prepare: () => () => {}, exists: () => true, navigate: () => {} };

/** A switch provider for a component test, and the commands that drive the mounted one. */
export function createSwitchFixture() {
  let mounted: WorkspaceSwitchController | null = null;
  let revision = 0;

  function Capture() {
    const controller = useWorkspaceSwitchControllerForTest();
    useLayoutEffect(() => {
      mounted = controller;
      return () => {
        mounted = null;
      };
    }, [controller]);
    return null;
  }

  function current(): WorkspaceSwitchController {
    if (!mounted) throw new Error("No switch provider is mounted");
    return mounted;
  }

  return {
    Provider({ children }: { children: ReactNode }) {
      return (
        <WorkspaceSwitchProvider bindNavigation={false} overrides={OVERRIDES}>
          <Capture />
          {children}
        </WorkspaceSwitchProvider>
      );
    },
    begin(destination: ActiveWorkspaceSelection) {
      act(() => {
        revision += 1;
        current().begin(destination, () => revision);
      });
    },
    cancel() {
      act(() => current().cancel());
    },
  };
}
