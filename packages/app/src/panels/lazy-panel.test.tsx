// @vitest-environment jsdom

import { render, screen, waitFor } from "@testing-library/react";
import { Component, type ReactNode, useState } from "react";
import { describe, expect, it } from "vitest";
import { createLazyPanel } from "./lazy-panel";

class RetryBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return <button onClick={() => this.setState({ failed: false })}>Retry</button>;
    }
    return this.props.children;
  }
}

describe("createLazyPanel", () => {
  it("shows the fallback, then the loaded panel", async () => {
    const Panel = createLazyPanel(
      async () =>
        ({ label }: { label: string }) => <p>{label}</p>,
      <p>loading</p>,
    );

    render(<Panel label="terminal" />);

    expect(screen.getByText("loading")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("terminal")).toBeTruthy());
  });

  it("starts a fresh load when the error boundary retries after a failed download", async () => {
    let attempts = 0;
    const Panel = createLazyPanel(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("network down");
        }
        return () => <p>loaded</p>;
      },
      <p>loading</p>,
    );
    function App() {
      const [, setTick] = useState(0);
      return (
        <RetryBoundary>
          <Panel />
          <button onClick={() => setTick((tick) => tick + 1)}>rerender</button>
        </RetryBoundary>
      );
    }
    const quietConsole = console.error;
    console.error = () => {};

    try {
      render(<App />);
      const retry = await screen.findByText("Retry");
      retry.click();

      await waitFor(() => expect(screen.getByText("loaded")).toBeTruthy());
      expect(attempts).toBe(2);
    } finally {
      console.error = quietConsole;
    }
  });
});
