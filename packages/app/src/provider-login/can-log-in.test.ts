import { describe, expect, test } from "vitest";
import { providerCanLogIn } from "./can-log-in";

const installed = { status: "installed" } as const;

describe("providerCanLogIn", () => {
  test("offers the login of an installed provider that has one", () => {
    expect(providerCanLogIn({ canLogin: true, inspection: installed })).toBe(true);
  });

  test("offers nothing for a provider without a login, such as a custom ACP provider", () => {
    expect(providerCanLogIn(null)).toBe(false);
    expect(providerCanLogIn(undefined)).toBe(false);
    expect(providerCanLogIn({ inspection: installed })).toBe(false);
  });

  test("offers nothing for a provider that is not installed on the host", () => {
    expect(providerCanLogIn({ canLogin: true })).toBe(false);
    expect(providerCanLogIn({ canLogin: true, inspection: { status: "not_installed" } })).toBe(
      false,
    );
  });
});
