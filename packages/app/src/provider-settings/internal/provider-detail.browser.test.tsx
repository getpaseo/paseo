import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { useSessionStore } from "@/stores/session-store";
import { ProviderDetail, type ProviderDetailState } from "./provider-detail";
import { renderInHost } from "./render-in-host";

const config = MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: false } });
const stay = () => {};
const toast: ToastApi = { copied: stay, show: () => stay, error: stay };

function connectHost(queryClient: QueryClient, serverId: string) {
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null);
  onTestFinished(() => store.clearSession(serverId));
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: serverId,
    version: null,
    features: { providerInstances: true },
  });
  queryClient.setQueryData(daemonConfigQueryKey(serverId), config);
}

function account(provider: string): ProviderDetailState {
  const fields = [{ type: "secret" as const, key: "token", label: "Token" }];
  return {
    provider,
    label: provider,
    presence: {
      kind: "found",
      entry: {
        provider,
        status: "ready",
        enabled: true,
        instanceSettings: { fields, values: {}, secretStatus: {} },
      },
    },
    canRemove: () => false,
    removing: false,
    remove: () => {},
  };
}

it("drops a typed secret when the same detail moves to another account", async () => {
  const queryClient = new QueryClient();
  connectHost(queryClient, "laptop");
  connectHost(queryClient, "server");
  const detail = (serverId: string, provider: string) => (
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toast}>
        <ProviderDetail serverId={serverId} detail={account(provider)} onOpenProvider={stay} />
      </ToastApiProvider>
    </QueryClientProvider>
  );
  const rerender = renderInHost(detail("laptop", "work"));
  const token = page.getByRole("textbox", { name: "Token", exact: true });

  await token.fill("sk-for-work");
  rerender(detail("laptop", "client"));
  await expect.element(token).toHaveValue("");

  await token.fill("sk-for-laptop");
  rerender(detail("server", "client"));
  await expect.element(token).toHaveValue("");
});
