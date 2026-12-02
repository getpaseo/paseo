import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { LoadingSpinner } from "./loading-spinner";

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  await i18n.changeLanguage("en");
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

it("announces itself as loading when the caller gives no label", async () => {
  act(() => root.render(<LoadingSpinner color="#888888" />));

  await expect.element(page.getByRole("progressbar", { name: "Loading..." })).toBeVisible();
});

it("announces what is loading when the caller names it", async () => {
  act(() => root.render(<LoadingSpinner color="#888888" accessibilityLabel="Loading commits" />));

  await expect.element(page.getByRole("progressbar", { name: "Loading commits" })).toBeVisible();
});
