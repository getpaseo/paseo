// @vitest-environment jsdom
import { act, render, waitFor } from "@testing-library/react";
import { router } from "expo-router";
import { expect, it, vi } from "vitest";
import { parseInternalLink } from "@getpaseo/protocol/internal-link";
import { installTestPlugins } from "@/plugins/testing";
import { AgentNavigationListener } from "./agent-navigation";

it("waits for the plugin catalog on launch and ignores superseded or invalid desktop links", async ({
  onTestFinished,
}) => {
  const target = parseInternalLink("paseo://h/srv/plugin/bots/surface/bot?param.botId=bot%202");
  const ready = vi.fn(async () => target);
  let send: (payload: unknown) => void = () => {};
  window.paseoDesktop = {
    agentNavigation: { ready },
    events: {
      on: (_event, handler) => {
        send = handler;
        return () => {};
      },
    },
  };
  const view = render(<AgentNavigationListener />);
  const bundle = `(function() {
    return { default(plugin) {
      plugin.addSurface("bot", () => null);
      return () => {};
    } };
  })`;
  onTestFinished(() => {
    view.unmount();
    delete window.paseoDesktop;
  });
  await waitFor(() => expect(ready).toHaveBeenCalledOnce());
  expect(router.navigate).not.toHaveBeenCalled();
  const installed = installTestPlugins([{ id: "bots", clientBundle: bundle }], "srv");
  onTestFinished(installed.clear);
  await waitFor(() =>
    expect(router.navigate).toHaveBeenCalledWith(
      "/h/srv/plugin/bots/surface/bot?param.botId=bot%202",
    ),
  );

  await act(async () => {
    send({ ...target, params: { constructor: "invalid" }, agentId: "other" });
    send({ ...target, serverId: "delayed" });
    send({ kind: "route", route: "/sessions" });
    const delayed = installTestPlugins([{ id: "bots", clientBundle: bundle }], "delayed");
    onTestFinished(delayed.clear);
  });
  expect(router.navigate).toHaveBeenCalledTimes(2);
  expect(router.navigate).toHaveBeenLastCalledWith("/sessions");
});
