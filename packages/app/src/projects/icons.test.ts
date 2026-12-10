/**
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import React, { type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import type { ProjectIconTarget } from "./icon-target";
import { resolveProjectIconLookup, useProjectIcons } from "./icons";

describe("project icon lookup", () => {
  const target = {
    projectId: "prj_host_local",
    iconWorkingDir: "/projects/paseo",
  };

  it("uses the host-local project ID with custom-icon-capable daemons", () => {
    expect(resolveProjectIconLookup(target, true)).toEqual({
      kind: "project",
      projectId: "prj_host_local",
    });
  });

  it("uses the project directory with legacy daemons", () => {
    expect(resolveProjectIconLookup(target, false)).toEqual({
      kind: "legacy",
      cwd: "/projects/paseo",
    });
  });

  it("waits while custom-icon capability is unknown", () => {
    expect(resolveProjectIconLookup(target, null)).toBeNull();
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
  it("keeps the returned Map reference when projectViewKey -> iconDataUri entries are unchanged", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);

    const { result, rerender } = renderHook(
      ({ projects }: { projects: readonly ProjectIconTarget[] }) => useProjectIcons({ projects }),
      {
        initialProps: {
          projects: [makeTarget("view-a", "prj-a"), makeTarget("view-b", "prj-b")],
        },
        wrapper,
      },
    );
    const firstMap = result.current;

    rerender({
      projects: [makeTarget("view-a", "prj-a"), makeTarget("view-b", "prj-b")],
    });

    expect(result.current).toBe(firstMap);
  });
});
