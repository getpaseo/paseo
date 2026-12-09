import { act, cleanup, render } from "@testing-library/react";
import { Text } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import { findHighlightRanges } from "@/components/ui/highlighted-text-segments";
import { createCommandCenterInteraction } from "./interaction";
import { projectCommandCenterRows, type CommandCenterFileResult } from "./results";
import {
  CommandCenterRowStateProvider,
  useCommandCenterPointerHover,
  useIsActiveCommandCenterRow,
  useQueryHighlightRanges,
} from "./row-state";

afterEach(cleanup);

const IDS = ["a", "b", "c", "d"];

function openInteraction() {
  const interaction = createCommandCenterInteraction(() => {});
  const projection = projectCommandCenterRows(
    [
      {
        id: "files",
        band: 0,
        rank: 0,
        title: "Files",
        results: IDS.map<CommandCenterFileResult>((id) => ({
          id,
          kind: "file",
          filePath: id,
          title: id,
          subtitle: "",
          run() {},
        })),
      },
    ],
    { singleLineRow: 40, twoLineRow: 60, threeLineRow: 80, sectionTitle: 20, sectionDivider: 10 },
  );
  const publish = () =>
    interaction.update({
      open: true,
      scopeKey: "tab:all",
      deferSelectionWhileLoading: false,
      query: interaction.getSnapshot().query,
      projection,
      loading: false,
    });
  publish();
  return { interaction, publish };
}

/** Each render of a probe appends one entry, so a test sees which rows woke. */
type RenderLog = string[];

function ActiveProbe({ id, log }: { id: string; log: RenderLog }) {
  const active = useIsActiveCommandCenterRow(id);
  log.push(id);
  return <Text testID={`row-${id}`}>{active ? "active" : "idle"}</Text>;
}

function HighlightProbe({ text, log }: { text: string; log: RenderLog }) {
  const ranges = useQueryHighlightRanges(text);
  log.push(text);
  return <Text testID="ranges">{JSON.stringify(ranges)}</Text>;
}

function HoverProbe() {
  const hover = useCommandCenterPointerHover();
  return <Text testID="hover">{hover ? "hover" : "no-hover"}</Text>;
}

describe("command center row state", () => {
  it("wakes only the rows that gain or lose the active row", () => {
    const { interaction } = openInteraction();
    const log: RenderLog = [];
    const view = render(
      <CommandCenterRowStateProvider value={interaction}>
        {IDS.map((id) => (
          <ActiveProbe key={id} id={id} log={log} />
        ))}
      </CommandCenterRowStateProvider>,
    );
    expect(IDS.map((id) => view.getByTestId(`row-${id}`).textContent)).toEqual([
      "active",
      "idle",
      "idle",
      "idle",
    ]);

    log.length = 0;
    act(() => {
      interaction.move("next");
    });

    expect(IDS.map((id) => view.getByTestId(`row-${id}`).textContent)).toEqual([
      "idle",
      "active",
      "idle",
      "idle",
    ]);
    expect([...log].sort()).toEqual(["a", "b"]);
  });

  it("re-renders a row's text only when a keystroke changes the characters it marks", () => {
    const { interaction, publish } = openInteraction();
    const log: RenderLog = [];
    const view = render(
      <CommandCenterRowStateProvider value={interaction}>
        <HighlightProbe text="alpha" log={log} />
      </CommandCenterRowStateProvider>,
    );
    expect(view.getByTestId("ranges").textContent).toBe("[]");

    log.length = 0;
    act(() => {
      interaction.setQuery("zq");
      publish();
    });
    act(() => {
      interaction.setQuery("zqx");
      publish();
    });
    expect(log).toEqual([]);

    act(() => {
      interaction.setQuery("al");
      publish();
    });
    const marked = findHighlightRanges("al", "alpha");
    expect(marked.length).toBeGreaterThan(0);
    expect(view.getByTestId("ranges").textContent).toBe(JSON.stringify(marked));
    expect(log).toEqual(["alpha"]);
  });

  it("lets the pointer hover rows after it moves, until the next keystroke", () => {
    const { interaction } = openInteraction();
    const view = render(
      <CommandCenterRowStateProvider value={interaction}>
        <HoverProbe />
      </CommandCenterRowStateProvider>,
    );
    expect(view.getByTestId("hover").textContent).toBe("no-hover");

    act(() => interaction.pointerMoved());
    expect(view.getByTestId("hover").textContent).toBe("hover");

    act(() => interaction.setQuery("a"));
    expect(view.getByTestId("hover").textContent).toBe("no-hover");
  });

  it("leaves a row outside the command center idle", () => {
    const log: RenderLog = [];
    const view = render(
      <>
        <ActiveProbe id="a" log={log} />
        <HighlightProbe text="alpha" log={log} />
        <HoverProbe />
      </>,
    );
    expect(view.getByTestId("row-a").textContent).toBe("idle");
    expect(view.getByTestId("ranges").textContent).toBe("[]");
    expect(view.getByTestId("hover").textContent).toBe("no-hover");
  });
});
