import React, { Component, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceRef, WorkspaceProvider } from "./context";
import { workspaceRef, type WorkspaceRef } from "./ref";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];
const capturedErrors: Error[] = [];

function recordCapturedError(error: Error): void {
  capturedErrors.push(error);
}

afterEach(() => {
  capturedErrors.length = 0;
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

class ErrorCapture extends Component<
  { onError: (error: Error) => void; children: ReactNode },
  { caught: boolean }
> {
  state = { caught: false };

  static getDerivedStateFromError(): { caught: boolean } {
    return { caught: true };
  }

  componentDidCatch(error: Error): void {
    this.props.onError(error);
  }

  render(): ReactNode {
    return this.state.caught ? null : this.props.children;
  }
}

describe("WorkspaceProvider", () => {
  it("provides the interned WorkspaceRef and updates when rebound", () => {
    const first = workspaceRef("host-a", "ws-1");
    const second = workspaceRef("host-b", "ws-2");
    const observed: WorkspaceRef[] = [];

    function Probe() {
      observed.push(useWorkspaceRef());
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    act(() => {
      root.render(
        <WorkspaceProvider workspace={first}>
          <Probe />
        </WorkspaceProvider>,
      );
    });
    expect(observed).toEqual([first]);
    expect(observed[0]).toBe(first);

    act(() => {
      root.render(
        <WorkspaceProvider workspace={second}>
          <Probe />
        </WorkspaceProvider>,
      );
    });
    expect(observed).toEqual([first, second]);
    expect(observed[1]).toBe(second);
  });

  it("throws cleanly when useWorkspaceRef is called outside WorkspaceProvider", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    function OutsideProbe() {
      useWorkspaceRef();
      return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });

    try {
      act(() => {
        root.render(
          <ErrorCapture onError={recordCapturedError}>
            <OutsideProbe />
          </ErrorCapture>,
        );
      });
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(capturedErrors).toHaveLength(1);
    expect(capturedErrors[0]?.message).toContain("WorkspaceProvider is required");
  });
});
