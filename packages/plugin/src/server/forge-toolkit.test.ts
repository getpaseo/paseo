import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ForgeAuthenticationError, ForgeCommandError } from "../forge.js";
import {
  buildUrl,
  createExternalProcessEnv,
  createForgeHttpClient,
  createForgePageGuard,
  parseCliJsonOutput,
  quoteWindowsArgument,
  redactCommandArgs,
  resolveTokenFromEnv,
  shouldUseWindowsShell,
} from "./forge-toolkit.js";

function makeHttp(
  respond: (c: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | null;
  }) => {
    status: number;
    body: string;
    headers?: Record<string, string>;
  },
  overrides: Partial<Parameters<typeof createForgeHttpClient>[0]> = {},
) {
  const calls: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string | null;
  }> = [];
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : null,
    };
    calls.push(call);
    const { status, body, headers } = respond(call);
    return Promise.resolve(new Response(body === "" ? null : body, { status, headers }));
  }) as typeof fetch;
  return {
    calls,
    http: createForgeHttpClient({
      brand: "Acme",
      baseUrl: "https://acme.test/api/v5",
      resolveToken: () => Promise.resolve("token-123"),
      fetchImpl,
      ...overrides,
    }),
  };
}

describe("forge toolkit", () => {
  const originalPlatform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
  });

  it("handles process env filtering, Windows quoting, CLI redaction, and CLI JSON parsing", () => {
    Object.defineProperty(process, "platform", { value: "win32", writable: true });
    expect([
      shouldUseWindowsShell("acme"),
      shouldUseWindowsShell("C:\\a.cmd"),
      shouldUseWindowsShell("C:\\a.exe"),
    ]).toEqual([true, true, false]);
    const escaped = quoteWindowsArgument(JSON.stringify({ title: "Ship & | ^ < > (safe) !" }));
    for (const token of ["^&", "^|", "^^", "^<", "^>", "^(", "^)", "^!"])
      expect(escaped).toContain(token);
    expect(quoteWindowsArgument("%PASEO_TEST_SECRET%", true)).toContain("^^^%");

    expect(
      createExternalProcessEnv(
        {
          PATH: "/bin",
          CUSTOM: "base",
          PASEO_NODE_ENV: "dev",
          ELECTRON_RUN_AS_NODE: "1",
          REMOVE: "1",
        },
        { CUSTOM: "overlay", PASEO_DESKTOP_MANAGED: "1", REMOVE: undefined },
      ),
    ).toEqual({ PATH: "/bin", CUSTOM: "overlay" });

    expect(
      redactCommandArgs(["api", "--body", "secret", "--search=private", "--page", "1"], {
        sensitiveFlags: ["--body", "--search"],
      }),
    ).toEqual(["api", "--body", "<redacted>", "--search=<redacted>", "--page", "1"]);
    expect(redactCommandArgs(["api", "--body"], { sensitiveFlags: ["--body"] })).toEqual([
      "api",
      "--body",
    ]);

    const run = (stdout: string) =>
      parseCliJsonOutput({
        commandName: "acme api",
        args: ["api"],
        cwd: "/repo",
        stdout,
        schema: z.object({ number: z.number() }),
        createCommandError: (p) => new ForgeCommandError({ brand: "Acme", binary: "acme" }, p),
      });
    expect(run('{"number":7}')).toEqual({ number: 7 });
    const stderrOf = (s: string) => {
      try {
        run(s);
      } catch (e) {
        return (e as ForgeCommandError).stderr;
      }
      throw new Error("expected throw");
    };
    expect(stderrOf("not json")).toContain("did not return valid JSON");
    expect(stderrOf('{"number":"7"}')).toContain("did not match the expected schema");
  });

  it("handles REST requests, headers, 204, custom token, URL building, env tokens, and classified errors", async () => {
    const { http, calls } = makeHttp((c) => {
      if (c.method === "POST") return { status: 201, body: '{"id":1}' };
      if (c.method === "PUT") return { status: 204, body: "" };
      return { status: 200, body: '{"number":7}', headers: { total_count: "42" } };
    });
    await expect(
      http.request({ cwd: "/repo", path: "/pulls/7", schema: z.object({ number: z.number() }) }),
    ).resolves.toEqual({ number: 7 });
    await http.request({
      cwd: "/repo",
      path: "/pulls",
      method: "POST",
      body: { title: "Fix" },
      schema: z.object({ id: z.number() }),
    });
    await expect(
      http.request({ cwd: "/repo", path: "/pulls/7/merge", method: "PUT", schema: z.undefined() }),
    ).resolves.toBeUndefined();
    expect((await http.send({ cwd: "/repo", path: "/pulls" })).headers.get("total_count")).toBe(
      "42",
    );
    expect(calls[0]?.headers.authorization).toBe("Bearer token-123");
    expect(calls[1]).toMatchObject({
      body: '{"title":"Fix"}',
      headers: { "content-type": "application/json" },
    });

    const custom = makeHttp(() => ({ status: 200, body: "{}" }), {
      applyToken: (t, req) => req.url.searchParams.set("access_token", t),
    });
    await custom.http.request({ cwd: "/repo", path: "/user", schema: z.object({}) });
    expect(custom.calls[0]?.url).toBe("https://acme.test/api/v5/user?access_token=token-123");

    await expect(
      makeHttp(() => ({ status: 200, body: "{}" }), {
        resolveToken: () => Promise.resolve(null),
      }).http.request({
        cwd: "/repo",
        path: "/user",
        schema: z.object({}),
      }),
    ).rejects.toBeInstanceOf(ForgeAuthenticationError);
    await expect(
      makeHttp(() => ({ status: 401, body: "bad creds" })).http.request({
        cwd: "/repo",
        path: "/user",
        schema: z.object({}),
      }),
    ).rejects.toMatchObject({ kind: "auth-failure", stderr: "bad creds" });
    await expect(
      makeHttp(() => ({ status: 404, body: "not found" })).http.request({
        cwd: "/repo",
        path: "/search",
        query: { q: "secret", page: 1 },
        redactQueryKeys: ["q"],
        schema: z.object({}),
      }),
    ).rejects.toMatchObject({ exitCode: 404, args: ["GET", "/search?q=<redacted>&page=1"] });
    await expect(
      makeHttp(() => ({ status: 200, body: '{"number":"bad"}' })).http.request({
        cwd: "/repo",
        path: "/pulls/7",
        schema: z.object({ number: z.number() }),
      }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("did not match the expected schema"),
    });
    await expect(
      createForgeHttpClient({
        brand: "Acme",
        baseUrl: "https://acme.test/api/v5",
        resolveToken: () => Promise.resolve("token"),
        timeoutMs: 5,
        fetchImpl: ((_i: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener("abort", () => rej(new Error("aborted")));
          })) as typeof fetch,
      }).request({ cwd: "/repo", path: "/user", schema: z.object({}) }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("timed out after 5ms") });

    expect(
      buildUrl("https://acme.test/api/v5", "/repos/a/b", {
        q: "x",
        n: null,
        u: undefined,
      }).toString(),
    ).toBe("https://acme.test/api/v5/repos/a/b?q=x");
    expect(resolveTokenFromEnv(["A", "B"], { A: " ", B: " tok " })).toBe("tok");
    expect(resolveTokenFromEnv(["A"], { A: "" })).toBeNull();
  });

  it("guards page-number pagination against repeats and unbounded continuations", () => {
    const g1 = createForgePageGuard({ brand: "Acme", pageSize: 10 });
    expect(g1.hasNextPage({ itemCount: 4, page: 1, visited: 4, total: undefined })).toBe(false);
    expect(g1.hasNextPage({ itemCount: 10, page: 1, visited: 10, total: 25 })).toBe(true);
    expect(g1.hasNextPage({ itemCount: 10, page: 3, visited: 25, total: 25 })).toBe(false);

    const g2 = createForgePageGuard({
      brand: "Acme",
      pageSize: 2,
      maxContinuationsWithoutTotal: 3,
    });
    g2.assertProgress({ itemCount: 1, pageKeys: ["1"] });
    expect(() => g2.assertProgress({ itemCount: 1, pageKeys: ["1"] })).not.toThrow();
    g2.assertProgress({ itemCount: 2, pageKeys: ["1", "2"] });
    expect(() => g2.assertProgress({ itemCount: 2, pageKeys: ["1", "2"] })).toThrow(
      "repeated a full page",
    );
    expect(g2.hasNextPage({ itemCount: 2, page: 3, visited: 6, total: undefined })).toBe(true);
    expect(() => g2.hasNextPage({ itemCount: 2, page: 4, visited: 8, total: undefined })).toThrow(
      "exceeded 3 continuations",
    );
  });
});
