import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectIconTarget } from "./icon-target";
import { useProjectIcons } from "./icons";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(() => {
  act(() => {
    root.render(null);
  });
});

function makeTarget(viewKey: string, projectId: string): ProjectIconTarget {
  return {
    projectViewKey: viewKey,
    serverId: "srv-1",
    projectId,
    iconWorkingDir: `/repo/${projectId}`,
  };
}

describe("useProjectIcons", () => {
  it("keeps the returned Map reference when projectViewKey -> iconDataUri entries are unchanged", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const observedMaps: Map<string, string | null>[] = [];

    function Probe({ projects }: { projects: readonly ProjectIconTarget[] }) {
      const icons = useProjectIcons({ projects });
      observedMaps.push(icons);
      return null;
    }

    const firstTargets = [makeTarget("view-a", "prj-a"), makeTarget("view-b", "prj-b")];
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe projects={firstTargets} />
        </QueryClientProvider>,
      );
    });

    const secondTargets = [makeTarget("view-a", "prj-a"), makeTarget("view-b", "prj-b")];
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe projects={secondTargets} />
        </QueryClientProvider>,
      );
    });

    expect(observedMaps.length).toBeGreaterThanOrEqual(2);
    expect(observedMaps[observedMaps.length - 1]).toBe(observedMaps[0]);
  });
});
