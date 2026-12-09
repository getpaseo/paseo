import { cleanup, render } from "@testing-library/react";
import { Text } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import { describeCompactTimeAgo } from "@/utils/time";
import { useCompactTimeAgo } from "./use-time-ago";

afterEach(cleanup);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Every label the row paints, in order, so a test sees a stale frame and not only the last one. */
function TimeProbe({ date, painted }: { date: Date | null; painted: string[] }) {
  const label = useCompactTimeAgo(date);
  painted.push(label);
  return <Text testID="time">{label}</Text>;
}

describe("useCompactTimeAgo", () => {
  it("paints a recycled row's new time on its first render, never the time it showed before", () => {
    const recent = new Date(Date.now() - 5 * MINUTE);
    const older = new Date(Date.now() - 3 * DAY);
    const recentLabel = describeCompactTimeAgo(recent).label;
    const olderLabel = describeCompactTimeAgo(older).label;
    expect(recentLabel).not.toBe(olderLabel);

    const painted: string[] = [];
    const view = render(<TimeProbe date={recent} painted={painted} />);
    expect(view.getByTestId("time").textContent).toBe(recentLabel);

    painted.length = 0;
    view.rerender(<TimeProbe date={older} painted={painted} />);
    expect(painted).not.toContain(recentLabel);
    expect(painted[0]).toBe(olderLabel);
    expect(view.getByTestId("time").textContent).toBe(olderLabel);

    painted.length = 0;
    view.rerender(<TimeProbe date={null} painted={painted} />);
    expect(new Set(painted)).toEqual(new Set([""]));
  });

  it("does not re-render when it is handed a fresh Date for the same instant", () => {
    const time = Date.now() - 5 * MINUTE;
    const painted: string[] = [];
    const view = render(<TimeProbe date={new Date(time)} painted={painted} />);
    const afterMount = painted.length;

    view.rerender(<TimeProbe date={new Date(time)} painted={painted} />);
    // The parent's render paints once; the hook adds no render of its own.
    expect(painted.length).toBe(afterMount + 1);
    expect(view.getByTestId("time").textContent).toBe(describeCompactTimeAgo(new Date(time)).label);
  });
});
