/**
 * @vitest-environment jsdom
 */
import React, { act } from "react";
import { View } from "react-native";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { SheetHeader } from "@/components/adaptive-modal-sheet";
import { BotSpecReadOnlyModal } from "./bot-spec-readonly-modal";

const sheetCapture = vi.hoisted(() => ({
  header: null as SheetHeader | null,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

// Only the sheet wrapper is replaced, so the header still receives the real `SheetHeaderSubtitle`.
vi.mock("@/components/adaptive-modal-sheet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/adaptive-modal-sheet")>();
  const ReactModule = await import("react");
  const AdaptiveModalSheet = ({
    visible,
    header,
    children,
    testID,
  }: {
    visible: boolean;
    header: SheetHeader;
    children?: React.ReactNode;
    testID?: string;
  }) => {
    sheetCapture.header = header;
    if (!visible) return null;
    return ReactModule.createElement(
      "div",
      { "data-testid": testID ?? "adaptive-modal-sheet" },
      children,
    );
  };
  return { ...actual, AdaptiveModalSheet };
});

vi.mock("@/components/ui/button", async () => {
  const ReactModule = await import("react");
  return {
    Button: ({ children }: { children?: React.ReactNode }) =>
      ReactModule.createElement("button", { type: "button" }, children),
  };
});

vi.mock("../internal/agent-profile-glyph", async () => {
  const ReactModule = await import("react");
  return { AgentProfileGlyph: () => ReactModule.createElement("span") };
});

const LOCKED_BOT: AgentProfile = {
  id: "bot-builder",
  name: "Bot Builder",
  provider: "claude",
  locked: true,
};

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sheetCapture.header = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderModal(): void {
  act(() => {
    root?.render(<BotSpecReadOnlyModal visible profile={LOCKED_BOT} onClose={vi.fn()} />);
  });
}

/** The header subtitle's text, or null when the subtitle is not a text-bearing element. */
function subtitleText(subtitle: React.ReactNode): string | null {
  if (!React.isValidElement<{ text?: unknown }>(subtitle)) return null;
  return typeof subtitle.props.text === "string" ? subtitle.props.text : null;
}

describe("BotSpecReadOnlyModal", () => {
  it("passes a SheetHeaderSubtitle element, not a bare string, as the header subtitle", () => {
    renderModal();

    expect(sheetCapture.header?.subtitle).not.toBeTypeOf("string");
    expect(subtitleText(sheetCapture.header?.subtitle)).toBe(
      "settings.host.agentProfiles.viewSpec",
    );
  });

  it("renders the header subtitle without a bare text node inside a View", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    renderModal();

    act(() => {
      root?.render(<View>{sheetCapture.header?.subtitle}</View>);
    });

    const textNodeErrors = consoleError.mock.calls.filter((call) =>
      String(call[0]).includes("A text node cannot be a child of a <View>"),
    );
    expect(textNodeErrors).toEqual([]);
  });
});
