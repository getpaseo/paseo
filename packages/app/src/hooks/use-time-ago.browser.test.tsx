import { cleanup, render } from "@testing-library/react";
import { act, Profiler, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceTimestamp } from "@/components/sidebar/workspace-trailing";
import { i18n } from "@/i18n/i18next";
import { describeCompactTimeAgo } from "@/utils/time";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("en");
});

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The timestamp's text at every commit, before effects run: what the screen shows that frame. */
const committed: string[] = [];
function recordCommittedText() {
  const timestamp = document.querySelector('[data-testid="sidebar-workspace-timestamp"]');
  committed.push(timestamp?.textContent ?? "");
}

function CommittedText({ children }: { children: ReactNode }) {
  return (
    <Profiler id="timestamp" onRender={recordCommittedText}>
      {children}
    </Profiler>
  );
}

describe("a relative timestamp", () => {
  it("shows a row's new time as soon as the row is handed it, never the time it showed before", () => {
    const recent = new Date(Date.now() - 5 * MINUTE);
    const older = new Date(Date.now() - 3 * DAY);
    const recentLabel = describeCompactTimeAgo(recent).label;
    const olderLabel = describeCompactTimeAgo(older).label;
    expect(recentLabel).not.toBe(olderLabel);

    const view = render(
      <CommittedText>
        <WorkspaceTimestamp enteredAt={recent} backdrop="surfaceSidebar" />
      </CommittedText>,
    );
    expect(view.getByTestId("sidebar-workspace-timestamp").textContent).toBe(recentLabel);

    committed.length = 0;
    view.rerender(
      <CommittedText>
        <WorkspaceTimestamp enteredAt={older} backdrop="surfaceSidebar" />
      </CommittedText>,
    );

    expect(committed.length).toBeGreaterThan(0);
    expect(new Set(committed)).toEqual(new Set([olderLabel]));
  });

  it("switches language when the app language changes", async () => {
    await i18n.changeLanguage("en");
    const fiveMinutesAgo = new Date(Date.now() - 5 * MINUTE);
    const view = render(
      <WorkspaceTimestamp enteredAt={fiveMinutesAgo} backdrop="surfaceSidebar" />,
    );
    expect(view.getByTestId("sidebar-workspace-timestamp").textContent).toBe("5m");

    await act(async () => {
      await i18n.changeLanguage("fr");
    });

    expect(view.getByTestId("sidebar-workspace-timestamp").textContent).toBe("5 min");
  });
});
