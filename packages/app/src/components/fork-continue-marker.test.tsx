/**
 * @vitest-environment jsdom
 */
import { i18n as testI18n } from "@/i18n/i18next";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

void testI18n;

const { theme } = await vi.hoisted(async () => {
  const { lightTheme } = await import("@/styles/theme");
  return { theme: lightTheme };
});

const { navigateToAgent, sessionState } = vi.hoisted(() => ({
  navigateToAgent: vi.fn(),
  sessionState: {
    sessions: {} as Record<
      string,
      { agents: Map<string, { archivedAt?: Date | null }>; agentDetails: Map<string, unknown> }
    >,
  },
}));

vi.hoisted(() => {
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
});

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: unknown) => (typeof factory === "function" ? factory(theme) : factory),
  },
  withUnistyles:
    (Component: React.ComponentType<Record<string, unknown>>) =>
    ({
      uniProps,
      ...rest
    }: {
      uniProps?: (theme: unknown) => Record<string, unknown>;
    } & Record<string, unknown>) => {
      const themed = uniProps ? uniProps(theme) : {};
      return React.createElement(Component, { ...rest, ...themed });
    },
}));

vi.mock("lucide-react-native/icons/split", () => ({
  default: () => <span data-icon="Split" />,
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onPress,
    testID,
  }: {
    children: React.ReactNode;
    onPress?: () => void;
    testID?: string;
  }) => (
    <button type="button" data-testid={testID} onClick={onPress}>
      {children}
    </button>
  ),
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (state: typeof sessionState) => unknown) => selector(sessionState),
}));

vi.mock("@/utils/navigate-to-agent", () => ({ navigateToAgent }));

const { ForkContinueMarker } = await import("./fork-continue-marker");

function setSourceAgent(agent: { archivedAt?: Date | null } | null) {
  sessionState.sessions = {
    srv: {
      agents: new Map(agent ? [["source", agent]] : []),
      agentDetails: new Map(),
    },
  };
}

beforeEach(() => {
  navigateToAgent.mockReset();
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ForkContinueMarker", () => {
  it("opens the source chat while it is available", () => {
    setSourceAgent({ archivedAt: null });
    render(<ForkContinueMarker serverId="srv" sourceAgentId="source" />);

    fireEvent.click(screen.getByTestId("fork-continue-marker-open-source"));
    expect(navigateToAgent).toHaveBeenCalledWith({ serverId: "srv", agentId: "source" });
    expect(screen.getByText("Continue from chat")).toBeTruthy();
  });

  it("shows plain text once the source chat is archived", () => {
    setSourceAgent({ archivedAt: new Date(1) });
    render(<ForkContinueMarker serverId="srv" sourceAgentId="source" />);

    expect(screen.queryByTestId("fork-continue-marker-open-source")).toBeNull();
    expect(screen.getByTestId("fork-continue-marker")).toBeTruthy();
    expect(
      screen.getByText("Continue from chat (source chat is no longer available)"),
    ).toBeTruthy();
  });

  it("shows plain text when the source chat is gone", () => {
    setSourceAgent(null);
    render(<ForkContinueMarker serverId="srv" sourceAgentId="source" />);

    expect(screen.queryByTestId("fork-continue-marker-open-source")).toBeNull();
  });
});
