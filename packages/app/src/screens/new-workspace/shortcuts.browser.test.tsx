import React, { useCallback, useMemo, useState, type ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { ActionScope, useActionScope } from "@/actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { useOverlayRegistration } from "@/keyboard";
import { useKeyboardShortcuts } from "@/keyboard/use-shortcuts";
import { findShortcutPlatform } from "@/pane-find";
import type { HostProjectListItem } from "@/projects/host-projects";
import type { HostProfile } from "@/types/host-connection";
import type { ExistingWorktree } from "./existing-worktrees";
import type { IsolationChoice, NewWorkspaceFormProps } from "./form";
import { projectOptionId } from "./project-picker";
import { NewWorkspaceShortcuts } from "./shortcuts";

const FIND_SHORTCUT = findShortcutPlatform().isMac ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}";
const HARNESS_STYLE = { width: 640 };
const CONSTRAINED_HARNESS_STYLE = {
  width: 640,
  height: 560,
  display: "flex",
  flexDirection: "column" as const,
};

function makeProject(name: string, serverId = "srv-1", dir?: string): HostProjectListItem {
  const workingDir = dir ?? `/work/${name}`;
  const key = dir ? `${name}:${dir}` : name;
  return {
    viewKey: `view:${serverId}:${key}`,
    projectKey: key,
    projectName: name,
    projectKind: "git",
    iconWorkingDir: workingDir,
    hosts: [
      {
        serverId,
        projectId: key,
        iconWorkingDir: workingDir,
        worktreeSupport: "supported",
      },
    ],
    workspaceKeys: [],
  };
}

function makeHost(serverId: string, label: string): HostProfile {
  return {
    serverId,
    label,
    appearance: { color: "none", badgeDisplay: null },
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

const DEFAULT_HOSTS = [
  makeHost("srv-1", "panta-rog"),
  makeHost("srv-2", "panta-pc"),
  makeHost("srv-3", "tk-work"),
];

const DEFAULT_PROJECTS = [
  makeProject("paseo"),
  makeProject("linkedin_explorer"),
  makeProject("internal/infrastructure"),
  makeProject("AUP Workspace"),
  makeProject("showytell"),
  makeProject("panta"),
  makeProject("talentkit/aup-monorepo"),
  makeProject("fleet"),
  makeProject("remodeco"),
  makeProject("BUP Workspace"),
  makeProject("skills"),
  makeProject("work"),
  makeProject("authoredup"),
  makeProject("authoredup-prompt-bench"),
];

function noop() {}

function KeyboardBridge() {
  useKeyboardShortcuts({
    enabled: true,
    isMobile: false,
    badgeModifierKey: null,
    claimKeyDown: () => false,
    keyUp: () => {},
    blur: () => {},
    handled: () => {},
  });
  return null;
}

function OverlayBlocker({ active }: { active: boolean }) {
  useOverlayRegistration({
    active,
    layer: 100,
    keys: ["Escape"],
    onKeyDown: () => false,
  });
  return null;
}

function ShortcutsHarness({
  isShortcutsActive = true,
  overlayOpen = false,
  isPending = false,
  projects = DEFAULT_PROJECTS,
  initialSelectedProject,
  selectInitialProject = true,
  supportsMultiplicity = true,
  canCreateWorktree = true,
  existingWorktrees = [],
  launchControl,
  isolationDetailControl,
  onImportSession,
  onAddHost = noop,
  onAddProject = noop,
  constrained = false,
  availableHeight,
}: {
  isShortcutsActive?: boolean;
  overlayOpen?: boolean;
  isPending?: boolean;
  projects?: HostProjectListItem[];
  initialSelectedProject?: HostProjectListItem | null;
  selectInitialProject?: boolean;
  supportsMultiplicity?: boolean;
  canCreateWorktree?: boolean;
  existingWorktrees?: readonly ExistingWorktree[];
  launchControl?: ReactElement;
  isolationDetailControl?: ReactElement | null;
  onImportSession?: () => void;
  onAddHost?: () => void;
  onAddProject?: () => void;
  constrained?: boolean;
  availableHeight?: number;
}) {
  const actionScope = useActionScope("paseo/new-workspace", { active: isShortcutsActive });
  const [selectedServerId, setSelectedServerId] = useState("srv-1");
  const [selectedProjectId, setSelectedProjectId] = useState(() => {
    if (initialSelectedProject) return projectOptionId(initialSelectedProject.viewKey);
    if (!selectInitialProject || projects.length === 0) return "";
    return projectOptionId(projects[0]!.viewKey);
  });
  const [isolationChoice, setIsolationChoice] = useState<IsolationChoice>("local");
  const [existingWorktreePath, setExistingWorktreePath] = useState<string | null>(null);

  const projectByOptionId = useMemo(
    () => new Map(projects.map((item) => [projectOptionId(item.viewKey), item])),
    [projects],
  );
  const selectedProject =
    projectByOptionId.get(selectedProjectId) ??
    (initialSelectedProject && projectOptionId(initialSelectedProject.viewKey) === selectedProjectId
      ? initialSelectedProject
      : null);

  const projectProp = useMemo<NewWorkspaceFormProps["project"]>(
    () => ({
      projectByOptionId,
      iconDataByProjectViewKey: new Map(),
      selectedProject,
      selectedOptionId: selectedProjectId,
      selectedServerId,
      onSelect: setSelectedProjectId,
      onAddProject,
    }),
    [onAddProject, projectByOptionId, selectedProject, selectedProjectId, selectedServerId],
  );

  const hostProp = useMemo<NewWorkspaceFormProps["host"]>(
    () => ({
      allHosts: DEFAULT_HOSTS,
      selectedServerId,
      onSelect: setSelectedServerId,
      onAddHost,
    }),
    [onAddHost, selectedServerId],
  );

  const handleChooseExistingWorktree = useCallback((path: string) => {
    setExistingWorktreePath(path);
    setIsolationChoice("existing");
  }, []);

  const isolationProp = useMemo<NewWorkspaceFormProps["isolation"]>(
    () => ({
      choice: isolationChoice,
      supportsMultiplicity,
      canCreateWorktree,
      onSelect: setIsolationChoice,
      existingWorktrees,
      existingWorktreePath,
      onChooseExistingWorktree: handleChooseExistingWorktree,
    }),
    [
      canCreateWorktree,
      existingWorktreePath,
      existingWorktrees,
      handleChooseExistingWorktree,
      isolationChoice,
      supportsMultiplicity,
    ],
  );

  const renderSummary = useCallback(
    () =>
      `${selectedServerId}|${selectedProject?.projectName ?? ""}|${isolationChoice}${
        existingWorktreePath ? `:${existingWorktreePath}` : ""
      }`,
    [existingWorktreePath, isolationChoice, selectedProject?.projectName, selectedServerId],
  );

  return (
    <div style={constrained ? CONSTRAINED_HARNESS_STYLE : HARNESS_STYLE}>
      <KeyboardBridge />
      <OverlayBlocker active={overlayOpen} />
      <ActionScope activation={actionScope}>
        <NewWorkspaceShortcuts
          project={projectProp}
          host={hostProp}
          isolation={isolationProp}
          isPending={isPending}
          isShortcutsActive={isShortcutsActive}
          availableHeight={availableHeight}
          launchControl={launchControl}
          isolationDetailControl={isolationDetailControl}
          onImportSession={onImportSession}
          agentControls={undefined}
          agentConfiguration={null}
          profilesDisabled={false}
        />
      </ActionScope>
      <textarea data-testid="mock-composer" aria-label="Message" />
      <div data-testid="selection-summary">{renderSummary()}</div>
    </div>
  );
}

describe("NewWorkspaceShortcuts keyboard navigation and project filter", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  function renderHarness(props?: React.ComponentProps<typeof ShortcutsHarness>) {
    return render(
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider>
          <ShortcutsHarness {...props} />
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    );
  }

  it("runs Ctrl+F -> type -> Tab -> arrow select -> Tab -> Isolation with single tab stops", async () => {
    renderHarness();

    const composer = document.querySelector<HTMLTextAreaElement>('[data-testid="mock-composer"]')!;
    const filterInput = document.querySelector<HTMLInputElement>(
      '[data-testid="new-workspace-project-filter-input"]',
    )!;
    const summary = document.querySelector<HTMLElement>('[data-testid="selection-summary"]')!;

    composer.focus();
    expect(document.activeElement).toBe(composer);

    await userEvent.keyboard(FIND_SHORTCUT);
    expect(document.activeElement).toBe(filterInput);

    await userEvent.type(filterInput, "auth");
    const projectOptions = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="new-workspace-project-shortcuts"] [role="option"]',
      ),
    );
    expect(projectOptions.map((el) => el.getAttribute("aria-label"))).toEqual([
      "authoredup",
      "authoredup-prompt-bench",
    ]);

    const clearButton = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-project-filter-clear"]',
    )!;
    expect(clearButton).not.toBeNull();
    expect(clearButton.tabIndex).toBe(-1);

    // Tab skips X and focuses the first matching option without mutating selection yet.
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(projectOptions[0]);
    expect(summary.textContent).toBe("srv-1|paseo|local");

    // ArrowRight selects the second matching project immediately.
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(projectOptions[1]);
    expect(summary.textContent).toBe("srv-1|authoredup-prompt-bench|local");
    expect(projectOptions[1]?.getAttribute("aria-selected")).toBe("true");

    // ArrowLeft selects the first matching project.
    await userEvent.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(projectOptions[0]);
    expect(summary.textContent).toBe("srv-1|authoredup|local");

    // Tab leaves Projects -> Add project -> Isolation -> Composer, and Shift+Tab reverses cleanly.
    const addHost = document.querySelector<HTMLElement>('[data-testid="new-workspace-add-host"]')!;
    const addProject = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-add-project"]',
    )!;
    const localIsolation = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-shortcut-isolation:local"]',
    )!;
    const worktreeIsolation = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-shortcut-isolation:worktree"]',
    )!;

    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(addProject);

    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(localIsolation);

    // Reverse Tab order: Isolation -> Add project -> Projects -> Filter -> Add host -> Host.
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(addProject);
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(projectOptions[0]);
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(filterInput);
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(addHost);
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(
      document.querySelector('[data-testid="new-workspace-shortcut-host:srv-1"]'),
    );

    // Forward Tab from Host -> Add host -> Filter -> Projects -> Add project -> Isolation.
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(addHost);
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(filterInput);
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(projectOptions[0]);
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(addProject);
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(localIsolation);

    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(worktreeIsolation);
    expect(summary.textContent).toBe("srv-1|authoredup|worktree");

    // Tab leaves Isolation as one control and reaches the composer.
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(composer);
  });

  it("clears the filter with Escape (from input or listbox) and with the X button", async () => {
    renderHarness();

    const filterInput = document.querySelector<HTMLInputElement>(
      '[data-testid="new-workspace-project-filter-input"]',
    )!;
    await userEvent.click(filterInput);
    await userEvent.type(filterInput, "fleet");

    const fleetOption = () =>
      document.querySelector<HTMLElement>(
        `[data-testid="new-workspace-shortcut-${projectOptionId("view:srv-1:fleet")}"]`,
      );
    expect(fleetOption()).not.toBeNull();

    // Space selects a single filtered match.
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(fleetOption());
    await userEvent.keyboard(" ");
    expect(document.querySelector('[data-testid="selection-summary"]')?.textContent).toBe(
      "srv-1|fleet|local",
    );

    // Escape inside the Projects listbox clears the active filter.
    await userEvent.keyboard("{Escape}");
    expect(filterInput.value).toBe("");
    expect(
      document.querySelectorAll('[data-testid="new-workspace-project-shortcuts"] [role="option"]'),
    ).toHaveLength(DEFAULT_PROJECTS.length);

    // Clicking X clears and keeps focus in the filter input.
    await userEvent.click(filterInput);
    await userEvent.type(filterInput, "skills");
    const clearButton = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-project-filter-clear"]',
    )!;
    await userEvent.click(clearButton);
    expect(filterInput.value).toBe("");
    expect(document.activeElement).toBe(filterInput);

    // Escape inside the filter input clears the query.
    await userEvent.type(filterInput, "remodeco");
    await userEvent.keyboard("{Escape}");
    expect(filterInput.value).toBe("");

    // Ctrl+F with existing query focuses and selects all text.
    await userEvent.type(filterInput, "work");
    const composer = document.querySelector<HTMLTextAreaElement>('[data-testid="mock-composer"]')!;
    composer.focus();
    await userEvent.keyboard(FIND_SHORTCUT);
    expect(document.activeElement).toBe(filterInput);
    expect(filterInput.selectionStart).toBe(0);
    expect(filterInput.selectionEnd).toBe(4);
  });

  it("navigates across wrapped project rows with ArrowDown and ArrowUp", async () => {
    renderHarness();

    const options = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="new-workspace-project-shortcuts"] [role="option"]',
      ),
    );
    // Select the first rendered option on row 1 so Tab lands on row 1.
    const firstOption = options[0]!;
    await userEvent.click(firstOption);
    const firstTop = firstOption.getBoundingClientRect().top;
    const secondRowOptions = options.filter((el) => el.getBoundingClientRect().top > firstTop + 10);
    expect(secondRowOptions.length).toBeGreaterThan(0);

    const filterInput = document.querySelector<HTMLInputElement>(
      '[data-testid="new-workspace-project-filter-input"]',
    )!;
    filterInput.focus();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(firstOption);

    await userEvent.keyboard("{ArrowDown}");
    expect(secondRowOptions).toContain(document.activeElement);

    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(firstOption);
  });

  it("selects and focuses the top filtered match when pressing Enter in the filter input", async () => {
    renderHarness();

    const filterInput = document.querySelector<HTMLInputElement>(
      '[data-testid="new-workspace-project-filter-input"]',
    )!;
    await userEvent.click(filterInput);
    await userEvent.type(filterInput, "remodeco");
    await userEvent.keyboard("{Enter}");

    const remodecoOption = document.querySelector<HTMLElement>(
      `[data-testid="new-workspace-shortcut-${projectOptionId("view:srv-1:remodeco")}"]`,
    )!;
    expect(document.activeElement).toBe(remodecoOption);
    expect(document.querySelector('[data-testid="selection-summary"]')?.textContent).toBe(
      "srv-1|remodeco|local",
    );
  });

  it("shows an empty state for unmatched queries and skips the empty box on Tab", async () => {
    renderHarness();

    const filterInput = document.querySelector<HTMLInputElement>(
      '[data-testid="new-workspace-project-filter-input"]',
    )!;
    await userEvent.click(filterInput);
    await userEvent.type(filterInput, "zzzz-missing");

    expect(
      document.querySelector('[data-testid="new-workspace-project-shortcuts-empty"]'),
    ).not.toBeNull();
    expect(
      document.querySelectorAll('[data-testid="new-workspace-project-shortcuts"] [role="option"]'),
    ).toHaveLength(0);

    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(
      document.querySelector('[data-testid="new-workspace-add-project"]'),
    );
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(
      document.querySelector('[data-testid="new-workspace-shortcut-isolation:local"]'),
    );
  });

  it("tracks Ctrl+F across active, covered, uncovered, inactive, pending, and unmounted states", async () => {
    const view = renderHarness({ isShortcutsActive: true, overlayOpen: false, isPending: false });
    const rerenderWith = (props: React.ComponentProps<typeof ShortcutsHarness>) =>
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <ShortcutsHarness {...props} />
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );

    const composer = () =>
      document.querySelector<HTMLTextAreaElement>('[data-testid="mock-composer"]')!;
    const filterInput = () =>
      document.querySelector<HTMLInputElement>(
        '[data-testid="new-workspace-project-filter-input"]',
      )!;

    // Active: Ctrl+F focuses the filter.
    composer().focus();
    await userEvent.keyboard(FIND_SHORTCUT);
    expect(document.activeElement).toBe(filterInput());

    // Covered by overlay: Ctrl+F leaves focus alone.
    rerenderWith({ isShortcutsActive: true, overlayOpen: true, isPending: false });
    composer().focus();
    await userEvent.keyboard(FIND_SHORTCUT);
    expect(document.activeElement).toBe(composer());

    // Uncovered again: Ctrl+F resumes focusing the filter.
    rerenderWith({ isShortcutsActive: true, overlayOpen: false, isPending: false });
    composer().focus();
    await userEvent.keyboard(FIND_SHORTCUT);
    expect(document.activeElement).toBe(filterInput());

    // Inactive screen: Ctrl+F does not steal focus.
    rerenderWith({ isShortcutsActive: false, overlayOpen: false, isPending: false });
    composer().focus();
    await userEvent.keyboard(FIND_SHORTCUT);
    expect(document.activeElement).toBe(composer());

    // Pending submission: Ctrl+F does not focus the read-only filter.
    rerenderWith({ isShortcutsActive: true, overlayOpen: false, isPending: true });
    composer().focus();
    await userEvent.keyboard(FIND_SHORTCUT);
    expect(document.activeElement).toBe(composer());

    // Unmounted: listener is gone without throwing.
    view.unmount();
    await userEvent.keyboard(FIND_SHORTCUT);
  });

  it("ignores composing Enter in the project filter", async () => {
    renderHarness();

    const filterInput = document.querySelector<HTMLInputElement>(
      '[data-testid="new-workspace-project-filter-input"]',
    )!;
    await userEvent.click(filterInput);
    await userEvent.type(filterInput, "remodeco");

    fireEvent.keyDown(filterInput, { key: "Enter", isComposing: true });
    expect(document.activeElement).toBe(filterInput);
    expect(document.querySelector('[data-testid="selection-summary"]')?.textContent).toBe(
      "srv-1|paseo|local",
    );
  });

  it("skips Isolation on Tab when every Isolation option is disabled", async () => {
    renderHarness({ selectInitialProject: false, canCreateWorktree: false });

    const addProject = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-add-project"]',
    )!;
    const composer = document.querySelector<HTMLTextAreaElement>('[data-testid="mock-composer"]')!;
    addProject.focus();
    expect(document.activeElement).toBe(addProject);

    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(composer);
  });

  it("shows New worktree selected and disables Project directory on hosts without multiplicity", () => {
    renderHarness({ supportsMultiplicity: false, canCreateWorktree: false });

    const localOption = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-shortcut-isolation:local"]',
    )!;
    const worktreeOption = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-shortcut-isolation:worktree"]',
    )!;
    expect(localOption.getAttribute("aria-disabled")).toBe("true");
    expect(worktreeOption.getAttribute("aria-selected")).toBe("true");
    expect(worktreeOption.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("shows a route-supplied selected project even before it appears in projectByOptionId", () => {
    const missingProject = makeProject("Missing project", "srv-1", "/tmp/missing-project");
    renderHarness({
      projects: DEFAULT_PROJECTS.slice(0, 2),
      initialSelectedProject: missingProject,
    });

    const missingOption = document.querySelector<HTMLElement>(
      `[data-testid="new-workspace-shortcut-${projectOptionId(missingProject.viewKey)}"]`,
    )!;
    expect(missingOption).not.toBeNull();
    expect(missingOption.getAttribute("aria-selected")).toBe("true");
    expect(missingOption.textContent).toContain("Missing project");
  });

  it("disambiguates same-named projects inline with their parent directory", () => {
    renderHarness({
      projects: [
        makeProject("app", "srv-1", "/work/acme/app"),
        makeProject("app", "srv-1", "/work/personal/app"),
      ],
    });

    const labels = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="new-workspace-project-shortcuts"] [role="option"]',
      ),
    ).map((el) => el.getAttribute("aria-label"));
    expect(labels).toEqual(["app · acme", "app · personal"]);
  });

  it("enforces one tabIndex=0 per enabled listbox and marks scroll containers tabIndex=-1", () => {
    renderHarness({ canCreateWorktree: false });

    const hostTabStops = document.querySelectorAll(
      '[data-testid="new-workspace-host-shortcuts"] [role="option"][tabindex="0"]',
    );
    const projectTabStops = document.querySelectorAll(
      '[data-testid="new-workspace-project-shortcuts"] [role="option"][tabindex="0"]',
    );
    const isolationTabStops = document.querySelectorAll(
      '[data-testid="new-workspace-isolation-shortcuts"] [role="option"][tabindex="0"]',
    );
    expect(hostTabStops).toHaveLength(1);
    expect(projectTabStops).toHaveLength(1);
    expect(isolationTabStops).toHaveLength(1);

    const disabledWorktree = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-shortcut-isolation:worktree"]',
    )!;
    expect(disabledWorktree.tabIndex).toBe(-1);

    const projectScroll = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-project-shortcuts-scroll"]',
    )!;
    expect(projectScroll.tabIndex).toBe(-1);

    const addHost = document.querySelector<HTMLElement>('[data-testid="new-workspace-add-host"]')!;
    const addProject = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-add-project"]',
    )!;
    expect(addHost.tabIndex).toBe(0);
    expect(addProject.tabIndex).toBe(0);
  });

  it("renders title actions, inline Add host/Add project buttons, and full isolation options", async () => {
    const onAddHost = vi.fn();
    const onAddProject = vi.fn();
    const onImportSession = vi.fn();
    const existingWorktrees: ExistingWorktree[] = [
      { path: "/work/paseo/.worktrees/feature-a", name: "feature-a", createdAt: null },
    ];
    renderHarness({
      existingWorktrees,
      onAddHost,
      onAddProject,
      onImportSession,
      launchControl: (
        <button type="button" data-testid="mock-launch-control">
          Chat
        </button>
      ),
      isolationDetailControl: (
        <button type="button" data-testid="mock-isolation-detail">
          from main
        </button>
      ),
    });

    const header = document.querySelector<HTMLElement>('[data-testid="new-workspace-title-row"]')!;
    const importButton = header.querySelector<HTMLElement>(
      '[data-testid="new-workspace-import-session"]',
    )!;
    const launchButton = header.querySelector<HTMLElement>('[data-testid="mock-launch-control"]')!;
    expect(importButton).not.toBeNull();
    expect(launchButton).not.toBeNull();

    await userEvent.click(importButton);
    expect(onImportSession).toHaveBeenCalledTimes(1);

    await userEvent.click(
      document.querySelector<HTMLElement>('[data-testid="new-workspace-add-host"]')!,
    );
    expect(onAddHost).toHaveBeenCalledTimes(1);

    await userEvent.click(
      document.querySelector<HTMLElement>('[data-testid="new-workspace-add-project"]')!,
    );
    expect(onAddProject).toHaveBeenCalledTimes(1);

    const existingOption = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-shortcut-isolation:existing"]',
    )!;
    expect(existingOption).not.toBeNull();
    expect(
      document.querySelector<HTMLElement>(
        '[data-testid="new-workspace-isolation-shortcuts"] [data-testid="mock-isolation-detail"]',
      ),
    ).not.toBeNull();

    await userEvent.click(existingOption);
    expect(document.querySelector('[data-testid="selection-summary"]')?.textContent).toBe(
      "srv-1|paseo|existing:/work/paseo/.worktrees/feature-a",
    );
  });

  it("keeps keyboard focus on the Host listbox when swapping hosts", async () => {
    renderHarness();

    const firstHost = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-shortcut-host:srv-1"]',
    )!;
    const secondHost = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-shortcut-host:srv-2"]',
    )!;

    firstHost.focus();
    expect(document.activeElement).toBe(firstHost);

    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(secondHost);
    expect(secondHost.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector('[data-testid="selection-summary"]')?.textContent).toBe(
      "srv-2|paseo|local",
    );
  });

  it("grows the Projects box with project count and scrolls once constrained", () => {
    const small = renderHarness({ projects: DEFAULT_PROJECTS.slice(0, 2), constrained: true });
    const smallHeight = document
      .querySelector<HTMLElement>('[data-testid="new-workspace-project-shortcuts-scroll"]')!
      .getBoundingClientRect().height;
    small.unmount();

    const manyProjects = Array.from({ length: 30 }, (_, index) =>
      makeProject(`project-stretch-${String(index).padStart(2, "0")}`),
    );
    renderHarness({ projects: manyProjects, constrained: true });
    const scroll = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-project-shortcuts-scroll"]',
    )!;
    expect(scroll.getBoundingClientRect().height).toBeGreaterThan(smallHeight);
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  });

  it("keeps at least one full row of Projects without overlapping Isolation at short heights", () => {
    const manyProjects = Array.from({ length: 30 }, (_, index) =>
      makeProject(`project-floor-${String(index).padStart(2, "0")}`),
    );
    renderHarness({ projects: manyProjects, availableHeight: 260 });

    const projectBand = document
      .querySelector<HTMLElement>('[data-testid="new-workspace-project-shortcuts"]')!
      .getBoundingClientRect();
    const isolationBand = document
      .querySelector<HTMLElement>('[data-testid="new-workspace-isolation-shortcuts"]')!
      .getBoundingClientRect();
    const scroll = document.querySelector<HTMLElement>(
      '[data-testid="new-workspace-project-shortcuts-scroll"]',
    )!;

    expect(scroll.getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
    expect(projectBand.bottom).toBeLessThanOrEqual(isolationBand.top + 0.5);
  });
});
