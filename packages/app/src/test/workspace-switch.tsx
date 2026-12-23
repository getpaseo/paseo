import React, { act, useState, type ReactNode } from "react";
import { Dimensions } from "react-native";
import { expect, vi } from "vitest";
import { page } from "vitest/browser";
import {
  SwitchDestinationProvider,
  useWaitForWorkspaceSwitch,
  useWorkspaceSwitchControllerForTest,
  useWorkspaceSwitchDestination,
  WorkspaceSwitchProvider,
} from "@/mobile-panels/switch-cover";
import type { WorkspaceSwitchController } from "@/mobile-panels/workspace-switch";
import type { WorkspaceRef } from "@/workspace/ref";

// For component tests of what a mounting workspace does while a switch into it is in flight.

const noop = () => {};

function overridesNavigating(navigate: () => void) {
  return { prepare: () => noop, navigate };
}

export const FRAME_MS = 16;

/** Resizes the page and resolves once React Native reads the new width, so layout can follow it. */
export async function resizeViewport(width: number, height: number): Promise<void> {
  await page.viewport(width, height);
  await expect.poll(() => Dimensions.get("window").width).toBe(width);
}

/** Stops the clock Reanimated animates on, so only `advanceFrames` moves the spinner delay. */
export function freezeAnimationClock(): void {
  vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
}

export async function advanceFrames(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

/** Whether a tap at the middle of `element` would reach it. */
export function takesTaps(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  return element.contains(hit);
}

/** Switches into `workspace` the way navigation does. Render the subject under `Provider`. */
export function createSwitchDriver(workspace: WorkspaceRef) {
  let controller: WorkspaceSwitchController | null = null;
  let waitForSwitch: (() => Promise<void>) | null = null;
  let show = noop;
  const overrides = overridesNavigating(() => show());
  function Probe() {
    controller = useWorkspaceSwitchControllerForTest();
    waitForSwitch = useWaitForWorkspaceSwitch();
    return null;
  }
  function mounted(): WorkspaceSwitchController {
    if (!controller) throw new Error("render the driver's Provider first");
    return controller;
  }
  function openingDestination() {
    const opening = mounted().getOpeningDestination(workspace.serverId, workspace.workspaceId);
    if (!opening) throw new Error("no switch is in flight");
    return opening;
  }
  return {
    Provider({ children }: { children?: ReactNode }) {
      return (
        <WorkspaceSwitchProvider overrides={overrides} bindNavigation={false}>
          <Probe />
          {children}
        </WorkspaceSwitchProvider>
      );
    },
    /** Mounts `children` when a switch navigates, reporting to it as the destination screen does. */
    Destination({ children }: { children: ReactNode }) {
      const [shown, setShown] = useState(false);
      show = () => setShown(true);
      const destination = useWorkspaceSwitchDestination(
        workspace.serverId,
        workspace.workspaceId,
        shown,
      );
      return (
        <SwitchDestinationProvider value={destination}>
          {shown ? children : null}
        </SwitchDestinationProvider>
      );
    },
    switching: () => mounted().getSnapshot(),
    begin: () =>
      act(async () => {
        const { serverId, workspaceId } = workspace;
        mounted().begin({ serverId, workspaceId }, noop);
      }),
    laidOut: () => act(async () => openingDestination().laidOut()),
    /** The destination lays out and shows its chat, which ends the switch. */
    reveal: () =>
      act(async () => {
        const opening = openingDestination();
        opening.laidOut();
        opening.present({ kind: "fallthrough", view: "chat" });
        // The switch ends some time after the reveal, once that frame has painted.
        await waitForSwitch?.();
      }),
    cancel: () => act(async () => mounted().cancel()),
  };
}
