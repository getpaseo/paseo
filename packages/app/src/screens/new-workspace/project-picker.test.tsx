// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { HostProjectListItem } from "@/projects/host-projects";
import { useNewWorkspaceProjectPicker } from "./project-picker";

function project(input: {
  viewKey: string;
  projectKey: string | null;
  projectId: string;
  projectName: string;
}): HostProjectListItem {
  return {
    ...input,
    projectKind: "git",
    iconWorkingDir: `/work/${input.projectId}`,
    hosts: [
      {
        serverId: "host",
        projectId: input.projectId,
        iconWorkingDir: `/work/${input.projectId}`,
        worktreeSupport: "supported",
      },
    ],
    workspaceKeys: [],
  };
}

describe("useNewWorkspaceProjectPicker", () => {
  it("preserves a manual choice when the routed project hydrates", () => {
    const routePlacement = project({
      viewKey: '["host","route-local"]',
      projectKey: null,
      projectId: "route-local",
      projectName: "Route project",
    });
    const hydratedRouteProject = project({
      viewKey: "remote:github.com/acme/route",
      projectKey: "remote:github.com/acme/route",
      projectId: "route-local",
      projectName: "Route project",
    });
    const manualProject = project({
      viewKey: "remote:github.com/acme/manual",
      projectKey: "remote:github.com/acme/manual",
      projectId: "manual-local",
      projectName: "Manual project",
    });
    const { result, rerender } = renderHook(
      ({ routeProject, projects }) =>
        useNewWorkspaceProjectPicker({
          selectedServerId: "host",
          projects,
          routeProject,
          routeProjectContextViewKey: routePlacement.viewKey,
          lastActiveProject: null,
          allowAllProjects: true,
        }),
      {
        initialProps: {
          routeProject: routePlacement,
          projects: [routePlacement, manualProject],
        },
      },
    );

    const manualOption = result.current.projectPickerOptions.find(
      (option) => option.label === manualProject.projectName,
    );
    expect(manualOption).toBeDefined();
    act(() => result.current.handleSelectProjectOption(manualOption!.id));
    expect(result.current.selectedProject).toEqual(manualProject);

    rerender({
      routeProject: hydratedRouteProject,
      projects: [hydratedRouteProject, manualProject],
    });

    expect(result.current.selectedProject).toEqual(manualProject);
  });
});

it("restores the admitted project when its catalog arrives after the stale route", () => {
  const route = project({
    viewKey: "route",
    projectKey: "route",
    projectId: "route",
    projectName: "Route",
  });
  const admitted = project({
    viewKey: "admitted",
    projectKey: "admitted",
    projectId: "admitted",
    projectName: "Admitted",
  });
  const { result, rerender } = renderHook(
    ({ projects }) =>
      useNewWorkspaceProjectPicker({
        selectedServerId: "host",
        projects,
        routeProject: route,
        routeProjectContextViewKey: route.viewKey,
        lastActiveProject: null,
        allowAllProjects: true,
        restoredProjectId: admitted.hosts[0]!.projectId,
      }),
    { initialProps: { projects: [route] } },
  );
  expect(result.current.selectedProject).toBeNull();
  expect(result.current.selectedSourceDirectory).toBeNull();
  rerender({ projects: [route, admitted] });
  expect(result.current.selectedProject).toEqual(admitted);
  expect(result.current.selectedSourceDirectory).toBe("/work/admitted");
  act(() => result.current.handleSelectProjectOption("project:route"));
  expect(result.current.selectedProject).toEqual(route);
  rerender({ projects: [route, admitted] });
  expect(result.current.selectedProject).toEqual(route);
});
