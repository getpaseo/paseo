// @vitest-environment jsdom

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import {
  createPostRestoreRevealHolds,
  type PostRestoreRevealHolds,
  PostRestoreRevealHoldsProvider,
  usePostRestoreRevealHold,
} from "./post-restore-reveal-holds";

function Chrome({ pending }: { pending: boolean }) {
  usePostRestoreRevealHold(pending);
  return null;
}

function Workspace(props: {
  holds: PostRestoreRevealHolds | null;
  pending: boolean;
  onScreen: boolean;
  mounted?: boolean;
}) {
  return (
    <PostRestoreRevealHoldsProvider holds={props.holds}>
      <RetainedPanelActivity active={props.onScreen}>
        {props.mounted === false ? null : <Chrome pending={props.pending} />}
      </RetainedPanelActivity>
    </PostRestoreRevealHoldsProvider>
  );
}

describe("post-restore reveal holds", () => {
  it("holds the reveal while on-screen chrome is pending and releases when it settles", () => {
    const holds = createPostRestoreRevealHolds();
    const view = render(<Workspace holds={holds} pending onScreen />);
    expect(holds.isHeld()).toBe(true);

    view.rerender(<Workspace holds={holds} pending={false} onScreen />);
    expect(holds.isHeld()).toBe(false);
  });

  it("does not hold for chrome in a hidden pane", () => {
    const holds = createPostRestoreRevealHolds();
    render(<Workspace holds={holds} pending onScreen={false} />);
    expect(holds.isHeld()).toBe(false);
  });

  it("releases when pending chrome unmounts", () => {
    const holds = createPostRestoreRevealHolds();
    const view = render(<Workspace holds={holds} pending onScreen />);
    view.rerender(<Workspace holds={holds} pending onScreen mounted={false} />);
    expect(holds.isHeld()).toBe(false);
  });

  it("releases when the handoff ends and the provider stops offering holds", () => {
    const holds = createPostRestoreRevealHolds();
    const view = render(<Workspace holds={holds} pending onScreen />);
    view.rerender(<Workspace holds={null} pending onScreen />);
    expect(holds.isHeld()).toBe(false);
  });
});
