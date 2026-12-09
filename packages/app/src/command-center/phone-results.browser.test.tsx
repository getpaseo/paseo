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
const EMPTY = <Text testID="empty">No results</Text>;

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

function Results({ rows }: { rows: readonly CommandCenterListRow[] }) {
  return (
    <View style={SCREEN}>
      <CommandCenterPhoneResults
        listRef={ignore}
        rows={rows}
        renderRow={renderRow}
        empty={EMPTY}
        frame={FRAME}
        onLayout={ignore}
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
});
