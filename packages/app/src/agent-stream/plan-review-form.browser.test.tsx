import React, { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { PlanReviewForm } from "./plan-review-form";

test.each([
  { action: "changes", isCompact: false },
  { action: "implementation", isCompact: true },
])("can stop stalled $action startup and keep the draft", async ({ action, isCompact }) => {
  await i18n.changeLanguage("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let rejectReview!: (error: Error) => void;
  let finishStop!: () => void;
  const review = new Promise<void>((_resolve, reject) => {
    rejectReview = reject;
  });
  const stop = new Promise<void>((resolve) => {
    finishStop = resolve;
  });
  const client = {
    reviewAgentPlan: vi.fn(() => review),
    cancelAgent: vi.fn(() => stop),
  };
  const onImplement = vi.fn(async () => undefined);
  const onClose = vi.fn();
  const onSubmitSuccess = vi.fn();
  const draft = "Keep the migration reversible.";

  const props: ComponentProps<typeof PlanReviewForm> = {
    permission: {
      key: "plan-request",
      agentId: "planning-agent",
      request: {
        id: "plan-request",
        kind: "plan",
        provider: "codex",
        name: "CodexPlanApproval",
      },
    },
    client,
    isAwaitingReview: true,
    isCompact,
    draft,
    onChangeDraft: (text) => root.render(<PlanReviewForm {...props} draft={text} />),
    onImplement,
    onClose,
    onSubmitSuccess,
  };

  try {
    act(() => root.render(<PlanReviewForm {...props} />));
    const submit = page.getByTestId(`plan-review-submit-${action}`);
    const stopButton = page.getByRole("button", { name: "Stop agent", exact: true });
    const cancelButton = page.getByRole("button", { name: "Cancel", exact: true });
    await expect.element(cancelButton).toBeEnabled();
    await act(async () => submit.click());
    await expect.element(stopButton).toBeEnabled();
    await expect.element(cancelButton).not.toBeInTheDocument();

    await act(async () => stopButton.click());
    expect(client.cancelAgent).toHaveBeenCalledExactlyOnceWith("planning-agent");
    await act(async () => rejectReview(new Error("The plan review was canceled.")));
    await expect.element(submit).toBeDisabled();

    await act(async () => finishStop());
    await expect.element(submit).toBeEnabled();
    await expect.element(page.getByTestId("plan-review-input")).toHaveValue(draft);
    await expect
      .element(page.getByTestId("plan-review-error"))
      .toHaveTextContent("The plan review was canceled.");
    await expect.element(cancelButton).toBeEnabled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onSubmitSuccess).not.toHaveBeenCalled();

    const input = page.getByTestId("plan-review-input");
    await act(async () => {
      await input.click();
      await userEvent.keyboard("{End}{Enter}{Shift>}{Enter}{/Shift}");
    });
    await expect.element(input).toHaveValue(draft + "\n\n");
    expect(client.reviewAgentPlan).toHaveBeenCalledTimes(1);
    expect(onImplement).not.toHaveBeenCalled();

    await act(async () => input.fill("   "));
    await expect.element(page.getByTestId("plan-review-submit-changes")).toBeDisabled();
    const implement = page.getByRole("button", { name: "Implement", exact: true });
    await expect.element(implement).toBeEnabled();
    await act(async () => implement.click());
    expect(onImplement).toHaveBeenCalledOnce();
    expect(onSubmitSuccess).toHaveBeenCalledOnce();
    expect(client.reviewAgentPlan).toHaveBeenCalledTimes(1);
  } finally {
    finishStop();
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
