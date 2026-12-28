import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ProgressBar } from "./progress-bar";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("tells assistive technology how far along it is", async () => {
  act(() => root.render(<ProgressBar percent={57} />));

  const bar = page.getByRole("progressbar");
  await expect.element(bar).toHaveAttribute("aria-valuenow", "57");
  await expect.element(bar).toHaveAttribute("aria-valuemin", "0");
  await expect.element(bar).toHaveAttribute("aria-valuemax", "100");
});

it("fills the track in proportion to the value", async () => {
  act(() => root.render(<ProgressBar percent={57} testID="bar" />));
  await expect.element(page.getByRole("progressbar")).toBeInTheDocument();

  const track = host.querySelector<HTMLElement>('[data-testid="bar"]')!;
  const fill = page.getByTestId("bar-fill").element();
  host.style.width = "200px";
  expect(track.getBoundingClientRect().height).toBe(4);
  expect(fill.getBoundingClientRect().width).toBeCloseTo(114, 0);
});

it("keeps the reported value within 0 to 100", async () => {
  act(() => root.render(<ProgressBar percent={140} />));
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");

  act(() => root.render(<ProgressBar percent={-5} />));
  await expect.element(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
});
