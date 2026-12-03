/**
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const removeHost = vi.hoisted(() => vi.fn());
vi.mock("./registry", () => ({ pluginRegistry: { removeHost } }));
vi.mock("./execution-approval", () => ({
  pluginExecutionApprovals: { clearHostPending: vi.fn() },
}));
vi.mock("@/contexts/voice-context", () => ({ useVoiceAudioEngineOptional: () => null }));
vi.mock("@/runtime/host-features", () => ({
  useHostFeature: () => false,
  // Unknown until server_info arrives: the catalog sync itself does nothing, only the host's lifetime is under test.
  useHostFeatureAvailability: () => null,
}));
vi.mock("@/runtime/host-runtime", () => ({ useHostRuntimeIsConnected: () => true }));

import { PluginCatalogSync } from "./catalog-sync";
import { PLUGIN_HOST_RELEASE_GRACE_MS } from "./host-lifetime";

const client = {} as never;
const queryClient = new QueryClient();
const mount = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <PluginCatalogSync serverId="host-a" client={client} />
    </QueryClientProvider>,
  );

beforeEach(() => {
  vi.useFakeTimers();
  removeHost.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

it("keeps plugin clients running when the root tree remounts (a web popstate)", () => {
  const first = mount();
  first.unmount();
  const second = mount();
  vi.advanceTimersByTime(PLUGIN_HOST_RELEASE_GRACE_MS * 2);

  expect(removeHost).not.toHaveBeenCalled();

  second.unmount();
  vi.advanceTimersByTime(PLUGIN_HOST_RELEASE_GRACE_MS);
  expect(removeHost).toHaveBeenCalledTimes(1);
  expect(removeHost).toHaveBeenCalledWith("host-a");
});
