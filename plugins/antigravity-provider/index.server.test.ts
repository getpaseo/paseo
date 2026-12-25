import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { expect, it, vi } from "vitest";
import contribute from "./index.server.js";

it("lists CLI and desktop sessions through separate Antigravity providers", () => {
  const providers: ProviderRegistration[] = [];
  const registerUsageSource = vi.fn();
  contribute({
    registerProvider(provider) {
      providers.push(provider);
    },
    registerUsageSource,
  });

  expect(providers).toMatchObject([
    { id: "antigravity", label: "Antigravity", command: ["agy", "acp"] },
    {
      id: "antigravity-ide",
      importOnly: true,
      label: "Antigravity Desktop",
      command: ["agy", "acp", "--app-data-dir", "antigravity"],
    },
  ]);
  expect(registerUsageSource).toHaveBeenCalledTimes(1);
});
