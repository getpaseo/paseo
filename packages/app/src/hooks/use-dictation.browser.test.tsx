import { cleanup, render } from "@testing-library/react";
import { Profiler } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import { useDictation } from "@/hooks/use-dictation";
import { i18n } from "@/i18n/i18next";

afterEach(cleanup);

const NOOP = () => {};

function recordCommitPhases(phases: string[]): React.ProfilerOnRenderCallback {
  return (_, phase) => {
    phases.push(phase);
  };
}

function DictationProbe({ targetKey }: { targetKey: string }) {
  const { status } = useDictation({ targetKey, client: null, onTranscript: NOOP });
  return <span data-testid="dictation-status">{status.kind}</span>;
}

describe("useDictation", () => {
  it("switches the target in one commit when already idle", () => {
    const phases: string[] = [];
    const onRender = recordCommitPhases(phases);
    const view = render(
      <I18nextProvider i18n={i18n}>
        <Profiler id="dictation" onRender={onRender}>
          <DictationProbe targetKey="first" />
        </Profiler>
      </I18nextProvider>,
    );

    expect(view.getByTestId("dictation-status").textContent).toBe("idle");
    phases.length = 0;

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <Profiler id="dictation" onRender={onRender}>
          <DictationProbe targetKey="second" />
        </Profiler>
      </I18nextProvider>,
    );

    expect(view.getByTestId("dictation-status").textContent).toBe("idle");
    expect(phases).toEqual(["update"]);
  });
});
