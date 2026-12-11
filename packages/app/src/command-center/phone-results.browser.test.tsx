import { cleanup, render, waitFor } from "@testing-library/react";
import { Text, View } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandCenterResultsFrame } from "./fullscreen";
import { CommandCenterPhoneResults } from "./phone-results";
import {
  projectCommandCenterRows,
  type CommandCenterFileResult,
  type CommandCenterListRow,
} from "./results";

afterEach(cleanup);

const FRAME: CommandCenterResultsFrame = {
  nearEndClearance: 0,
  list: { ListFooterComponent: <View /> },
};
const SCREEN = { height: 600, width: 390 };
const ignore = () => {};
const UNDER_THE_BAR: CommandCenterResultsFrame = { ...FRAME, nearEndClearance: 80 };
const viewportLengths: number[] = [];
function recordViewportLength(length: number) {
  viewportLengths.push(length);
}
const EMPTY = <Text testID="empty">No results</Text>;
const SEARCHING_FOOTER = <Text testID="searching-footer">Searching archived…</Text>;

function rowsFor(titles: readonly string[]): readonly CommandCenterListRow[] {
  return projectCommandCenterRows(
    [
      {
        id: "files",
        band: 0,
        rank: 0,
        title: "Files",
        results: titles.map<CommandCenterFileResult>((title) => ({
          id: title,
          kind: "file",
          filePath: title,
          title,
          subtitle: "",
          run() {},
        })),
      },
    ],
    { singleLineRow: 40, twoLineRow: 60, threeLineRow: 80, sectionTitle: 20, sectionDivider: 10 },
    "bottom-up",
  ).rows;
}

function renderRow(row: CommandCenterListRow) {
  return (
    <Text testID="row">{row.kind === "section" ? `section ${row.title}` : row.result.id}</Text>
  );
}

function Results({
  rows,
  frame = FRAME,
  empty = EMPTY,
  footer = null,
  onViewportLength = ignore,
}: {
  rows: readonly CommandCenterListRow[];
  frame?: CommandCenterResultsFrame;
  empty?: React.ReactElement | null;
  footer?: React.ReactElement | null;
  onViewportLength?: (length: number) => void;
}) {
  return (
    <View style={SCREEN}>
      <CommandCenterPhoneResults
        listRef={ignore}
        rows={rows}
        renderRow={renderRow}
        empty={empty}
        footer={footer}
        frame={frame}
        onViewportLength={onViewportLength}
        onTouchStart={ignore}
        onEndReached={undefined}
      />
    </View>
  );
}

async function expectShownRows(view: ReturnType<typeof render>, expected: string[]) {
  await waitFor(() => {
    const shown = view.queryAllByTestId("row").map((row) => row.textContent);
    expect([...shown].sort()).toEqual([...expected].sort());
  });
}

describe("CommandCenterPhoneResults", () => {
  it("shows the rows for each query: narrowing, then clearing back to every row", async () => {
    const all = ["alpha.ts", "beta.ts", "gamma.ts"];
    const view = render(<Results rows={rowsFor(all)} />);
    await expectShownRows(view, ["section Files", ...all]);

    view.rerender(<Results rows={rowsFor(["beta.ts"])} />);
    await expectShownRows(view, ["section Files", "beta.ts"]);

    view.rerender(<Results rows={rowsFor(all)} />);
    await expectShownRows(view, ["section Files", ...all]);
  });

  it("shows the empty state when the query matches nothing, and the rows again once it does", async () => {
    const view = render(<Results rows={[]} />);
    await waitFor(() => expect(view.getByTestId("empty").textContent).toBe("No results"));
    expect(view.queryAllByTestId("row")).toHaveLength(0);

    view.rerender(<Results rows={rowsFor(["alpha.ts"])} />);
    await expectShownRows(view, ["section Files", "alpha.ts"]);
    expect(view.queryByTestId("empty")).toBeNull();
  });

  it("counts only the rows above the floating bar as in view, so a selection is scrolled clear of it", async () => {
    viewportLengths.length = 0;
    render(
      <Results
        rows={rowsFor(["alpha.ts"])}
        frame={UNDER_THE_BAR}
        onViewportLength={recordViewportLength}
      />,
    );
    await waitFor(() =>
      expect(viewportLengths.at(-1)).toBe(SCREEN.height - UNDER_THE_BAR.nearEndClearance),
    );
  });

  it("renders a quiet far-end footer upright even when no near-band rows exist yet", async () => {
    const view = render(<Results rows={[]} empty={null} footer={SEARCHING_FOOTER} />);
    await waitFor(() =>
      expect(view.getByTestId("searching-footer").textContent).toBe("Searching archived…"),
    );
    expect(view.queryByTestId("empty")).toBeNull();
  });
});
