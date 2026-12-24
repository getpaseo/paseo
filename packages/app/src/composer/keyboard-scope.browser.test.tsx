import React, { useEffect } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ActionRegistryProvider, useActionHandler } from "@/actions";
import { createCoreRegistries, type CoreRegistries } from "@/core-actions";
import type { KeyboardShortcutContext } from "@/keyboard";
import {
  ComposerKeyboardScopeProvider,
  useComposerKeyboardActions,
  useComposerKeyboardScope,
} from "./keyboard-scope";

const DESKTOP: KeyboardShortcutContext = {
  isMac: false,
  usesDesktopBindings: true,
  focusScope: "message-input",
  commandCenterOpen: false,
};

const COMPOSER_ACTIONS = ["paseo/agent.interrupt", "paseo/message-input.focus"];

interface ComposerProps {
  name: string;
  ran: string[];
  isActive?: boolean;
  isInputFocused?: boolean;
}

function ComposerKeys({ name, ran, isInputFocused = false }: ComposerProps) {
  const { reportInputFocus } = useComposerKeyboardScope();
  useEffect(() => reportInputFocus(isInputFocused), [isInputFocused, reportInputFocus]);
  useComposerKeyboardActions(COMPOSER_ACTIONS, (invocation) => {
    ran.push(`${name} ${invocation.actionId}`);
  });
  return null;
}

function Composer(props: ComposerProps) {
  const isActive = props.isActive ?? true;
  return (
    <ComposerKeyboardScopeProvider
      isPaneFocused={isActive}
      isActiveComposer={isActive}
      isCommandCenterTarget={isActive}
    >
      <ComposerKeys {...props} />
    </ComposerKeyboardScopeProvider>
  );
}

/**
 * Settings registers Escape like the app shell does: while it covers the
 * workspace on a wide layout. It covers nothing on a compact layout.
 */
function Settings({ ran, coversWorkspace }: { ran: string[]; coversWorkspace: boolean }) {
  useActionHandler(
    "paseo/agent.interrupt",
    () => {
      ran.push("settings closed");
    },
    { enabled: coversWorkspace },
  );
  return null;
}

let core: CoreRegistries;

function renderApp(children: React.ReactNode) {
  core = createCoreRegistries();
  const view = render(
    <ActionRegistryProvider actions={core.actions} scopes={core.scopes}>
      {children}
    </ActionRegistryProvider>,
  );
  return (next: React.ReactNode) =>
    view.rerender(
      <ActionRegistryProvider actions={core.actions} scopes={core.scopes}>
        {next}
      </ActionRegistryProvider>,
    );
}

function press(key: string, modifiers: { ctrlKey?: boolean; repeat?: boolean } = {}) {
  act(() => {
    core.keybindings.dispatchKeyDown(
      {
        key,
        code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
        altKey: false,
        ctrlKey: modifiers.ctrlKey ?? false,
        metaKey: false,
        shiftKey: false,
        repeat: modifiers.repeat ?? false,
      },
      DESKTOP,
    );
  });
}

afterEach(() => {
  cleanup();
});

describe("composer keyboard actions", () => {
  it("go to the composer whose input has focus, not the one that activated last", () => {
    const ran: string[] = [];
    const rerender = renderApp(<Composer name="main pane" ran={ran} isInputFocused />);
    rerender(
      <>
        <Composer name="main pane" ran={ran} isInputFocused />
        <Composer name="explorer dock" ran={ran} />
      </>,
    );

    press("Escape");
    press("l", { ctrlKey: true });

    expect(ran).toEqual(["main pane paseo/agent.interrupt", "main pane paseo/message-input.focus"]);
  });

  it("follow the focus when it moves to another composer's input", () => {
    const ran: string[] = [];
    const rerender = renderApp(
      <>
        <Composer name="main pane" ran={ran} isInputFocused />
        <Composer name="explorer dock" ran={ran} />
      </>,
    );
    rerender(
      <>
        <Composer name="main pane" ran={ran} />
        <Composer name="explorer dock" ran={ran} isInputFocused />
      </>,
    );

    press("Escape");

    expect(ran).toEqual(["explorer dock paseo/agent.interrupt"]);
  });

  it("stay with the last-focused composer after its input blurs", () => {
    const ran: string[] = [];
    const rerender = renderApp(<Composer name="main pane" ran={ran} isInputFocused />);
    rerender(
      <>
        <Composer name="main pane" ran={ran} isInputFocused />
        <Composer name="explorer dock" ran={ran} />
      </>,
    );
    // Clicking the main pane's timeline blurs its input.
    rerender(
      <>
        <Composer name="main pane" ran={ran} />
        <Composer name="explorer dock" ran={ran} />
      </>,
    );

    press("Escape");

    expect(ran).toEqual(["main pane paseo/agent.interrupt"]);
  });

  it("go to the innermost composer once the last-focused composer deactivates", () => {
    const ran: string[] = [];
    const rerender = renderApp(
      <>
        <Composer name="explorer dock" ran={ran} />
        <Composer name="main pane" ran={ran} isInputFocused />
      </>,
    );
    rerender(
      <>
        <Composer name="explorer dock" ran={ran} />
        <Composer name="main pane" ran={ran} isActive={false} />
      </>,
    );

    press("Escape");

    expect(ran).toEqual(["explorer dock paseo/agent.interrupt"]);
  });

  it("go to the innermost composer while no composer input has had focus", () => {
    const ran: string[] = [];
    renderApp(
      <>
        <Composer name="running agent" ran={ran} />
        <Composer name="new workspace draft" ran={ran} />
      </>,
    );

    press("Escape");

    expect(ran).toEqual(["new workspace draft paseo/agent.interrupt"]);
  });

  it("ignore an inactive composer's focused input", () => {
    const ran: string[] = [];
    renderApp(
      <>
        <Composer name="covered" ran={ran} isActive={false} isInputFocused />
        <Composer name="main pane" ran={ran} />
      </>,
    );

    press("Escape");

    expect(ran).toEqual(["main pane paseo/agent.interrupt"]);
  });

  it("interrupt once per Escape press, however long the key is held", () => {
    const ran: string[] = [];
    renderApp(<Composer name="main pane" ran={ran} isInputFocused />);

    press("Escape");
    for (let i = 0; i < 30; i += 1) press("Escape", { repeat: true });
    expect(ran).toEqual(["main pane paseo/agent.interrupt"]);

    press("Escape");
    expect(ran).toEqual(["main pane paseo/agent.interrupt", "main pane paseo/agent.interrupt"]);
  });
});

describe("Escape on Settings over a running agent", () => {
  it("closes desktop Settings even when the agent's composer activates after it", () => {
    const ran: string[] = [];
    const rerender = renderApp(<Settings ran={ran} coversWorkspace />);
    // Desktop Settings covers the workspace, so its composers are inactive.
    rerender(
      <>
        <Settings ran={ran} coversWorkspace />
        <Composer name="running agent" ran={ran} isActive={false} isInputFocused />
      </>,
    );

    press("Escape");

    expect(ran).toEqual(["settings closed"]);
  });

  it("interrupts the agent on compact Settings", () => {
    const ran: string[] = [];
    renderApp(
      <>
        <Settings ran={ran} coversWorkspace={false} />
        <Composer name="running agent" ran={ran} />
      </>,
    );

    press("Escape");

    expect(ran).toEqual(["running agent paseo/agent.interrupt"]);
  });
});
