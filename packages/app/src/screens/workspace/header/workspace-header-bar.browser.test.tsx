import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { WorkspaceHeaderBar, type WorkspaceHeaderBarProps } from "./workspace-header-bar";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const PROPS: WorkspaceHeaderBarProps = {
  isLoading: false,
  title: "Fix login",
  subtitle: <span data-testid="slot-subtitle">paseo</span>,
  leading: <span data-testid="slot-leading" />,
  menu: <span data-testid="slot-menu" />,
  trailing: <span data-testid="slot-trailing" />,
};

function mount() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  return (props: Partial<WorkspaceHeaderBarProps> = {}) =>
    act(() => root?.render(<WorkspaceHeaderBar {...PROPS} {...props} />));
}

function find(testId: string): Element | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

/** The test ids present, in document order. */
function renderedOrder(): string[] {
  const ids = Array.from(container?.querySelectorAll("[data-testid]") ?? [], (element) =>
    element.getAttribute("data-testid"),
  );
  return ids.filter((id): id is string => /^(slot-|workspace-header-title)/.test(id ?? ""));
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

it("lays out the title, subtitle and slots in reading order", () => {
  const render = mount();
  render();

  expect(find("workspace-header-title")?.textContent).toBe("Fix login");
  expect(find("slot-subtitle")?.textContent).toBe("paseo");
  expect(renderedOrder()).toEqual([
    "slot-leading",
    "workspace-header-title",
    "slot-subtitle",
    "slot-menu",
    "slot-trailing",
  ]);
});

it("holds back the title and subtitle while loading, keeping the controls", () => {
  const render = mount();
  render({ isLoading: true });

  expect(renderedOrder()).toEqual(["slot-leading", "slot-menu", "slot-trailing"]);
});

it("leaves the menu out when it is drawn elsewhere", () => {
  const render = mount();
  render({ menu: null });

  expect(find("slot-menu")).toBeNull();
  expect(find("slot-trailing")).not.toBeNull();
});
