import type { UsageAccount, UsageReport, UsageScope } from "@getpaseo/plugin/server/usage";
import type { UsageInput } from "../shared/input.js";
import { readTraeLogin, resolveTraeHome, type TraeLogin } from "./stores.js";

export async function discover(scope: UsageScope): Promise<UsageAccount[]> {
  const home = resolveHome(scope);
  if (home === null) return [];
  const login = await readTraeLogin(home);
  if (!login) return [];
  return [
    {
      key: `trae-${login.userId}`,
      label: accountLabel(login),
      harness: "Trae",
      provider: "traecli",
      input: { store: "file", locator: home },
    },
  ];
}

function resolveHome(scope: UsageScope): string | null {
  if (scope.kind === "global") return resolveTraeHome();
  if (scope.provider !== "traecli") return null;
  return scope.env.TRAECLI_HOME ?? resolveTraeHome();
}

function accountLabel(login: TraeLogin): string {
  if (login.userName && login.tenantName) return `${login.userName} (${login.tenantName})`;
  return login.userName ?? login.userId;
}

export async function fetchUsage(
  _input: UsageInput,
  _fetchApi?: typeof fetch,
): Promise<UsageReport> {
  return { status: "error", error: "not implemented" };
}
