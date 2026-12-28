import { describe, expect, it, vi } from "vitest";
import {
  createExternalProtocolPolicy,
  parsePersistedExternalProtocols,
  serializePersistedExternalProtocols,
  type ExternalProtocolPromptRequest,
  type ExternalProtocolPromptResult,
  type ExternalProtocolStorage,
} from "./external-protocol-policy.js";

function createMemoryStorage(initial: string[] = []): ExternalProtocolStorage & {
  saved: string[][];
  data: string[];
} {
  const storage = {
    data: [...initial],
    saved: [] as string[][],
    async load() {
      return [...storage.data];
    },
    async save(protocols: readonly string[]) {
      storage.data = [...protocols];
      storage.saved.push([...protocols]);
    },
  };
  return storage;
}

describe("shared external protocol policy", () => {
  it("allows web URLs and rejects blocked or internal paseo:// URLs without prompting", async () => {
    const prompt =
      vi.fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>();
    const policy = createExternalProtocolPolicy({
      storage: createMemoryStorage(),
      prompt,
    });

    expect(await policy.authorize("https://paseo.sh/docs")).toBe(true);
    expect(await policy.authorize("http://localhost:3000")).toBe(true);
    expect(await policy.authorize("paseo://h/s1/agent/a1")).toBe(false);
    expect(await policy.authorize("paseo://pair#offer=abc")).toBe(false);
    expect(await policy.authorize("file:///etc/passwd")).toBe(false);
    expect(await policy.authorize("intent://scan")).toBe(false);
    expect(await policy.authorize("ms-msdt:/id")).toBe(false);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("prompts for custom schemes, remembers alwaysAllow, and resets cleanly", async () => {
    const storage = createMemoryStorage();
    const prompt = vi
      .fn<
        (request: ExternalProtocolPromptRequest<string>) => Promise<ExternalProtocolPromptResult>
      >()
      .mockResolvedValueOnce({ allowed: true, alwaysAllow: false })
      .mockResolvedValueOnce({ allowed: true, alwaysAllow: true })
      .mockResolvedValueOnce({ allowed: false, alwaysAllow: true });

    const policy = createExternalProtocolPolicy<string>({ storage, prompt });

    expect(await policy.authorize("VSCODE://file/one.ts", "win-1")).toBe(true);
    expect(prompt).toHaveBeenNthCalledWith(1, {
      protocol: "vscode:",
      url: "vscode://file/one.ts",
      context: "win-1",
    });
    expect(await policy.listAllowedProtocols()).toEqual([]);

    expect(await policy.authorize("vscode://file/two.ts", "win-2")).toBe(true);
    expect(await policy.authorize("vscode://file/three.ts", "win-2")).toBe(true);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(await policy.listAllowedProtocols()).toEqual(["vscode:"]);

    expect(await policy.authorize("cursor://file/a.ts", "win-1")).toBe(false);
    expect(await policy.listAllowedProtocols()).toEqual(["vscode:"]);

    await policy.resetAllowedProtocols();
    expect(await policy.listAllowedProtocols()).toEqual([]);
    expect(storage.data).toEqual([]);
  });

  it("serializes concurrent prompts, drops exact duplicate in-flight URLs, and respects reset races", async () => {
    const storage = createMemoryStorage();
    let resolveFirst!: (result: ExternalProtocolPromptResult) => void;
    let resolveSecond!: (result: ExternalProtocolPromptResult) => void;
    const prompt = vi
      .fn<(request: ExternalProtocolPromptRequest) => Promise<ExternalProtocolPromptResult>>()
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockImplementationOnce(() => new Promise((resolve) => (resolveSecond = resolve)));

    const policy = createExternalProtocolPolicy({ storage, prompt });

    const reqA = policy.authorize("vscode://file/a.ts");
    const reqDupA = policy.authorize("vscode://file/a.ts");
    const reqB = policy.authorize("vscode://file/b.ts");

    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    expect(await reqDupA).toBe(false);

    // Reset while prompt A is in-flight: approving with alwaysAllow must not resurrect storage.
    await policy.resetAllowedProtocols();
    resolveFirst({ allowed: true, alwaysAllow: true });
    expect(await reqA).toBe(true);
    expect(await policy.listAllowedProtocols()).toEqual([]);

    // URL B still gets its own prompt because A's alwaysAllow was invalidated by reset.
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    resolveSecond({ allowed: false, alwaysAllow: false });
    expect(await reqB).toBe(false);
  });

  it("filters tampered persisted entries and fails closed on corrupt JSON", () => {
    const json = JSON.stringify({
      version: 1,
      allowedProtocols: ["file:", "paseo:", "intent:", "VSCODE:", "cursor:", "bad scheme"],
    });
    expect(parsePersistedExternalProtocols(json)).toEqual(["cursor:", "vscode:"]);

    const serialized = serializePersistedExternalProtocols(["ZED:", "file:", "paseo:", "zed:"]);
    expect(parsePersistedExternalProtocols(serialized)).toEqual(["zed:"]);
    expect(() => parsePersistedExternalProtocols("{bad")).toThrow();
    expect(() =>
      parsePersistedExternalProtocols(JSON.stringify({ version: 2, allowedProtocols: ["zed:"] })),
    ).toThrow();
    expect(() =>
      parsePersistedExternalProtocols(
        JSON.stringify({ version: 1, allowedProtocols: ["zed:"], extra: true }),
      ),
    ).toThrow();
    expect(() =>
      parsePersistedExternalProtocols(JSON.stringify({ version: 1, allowedProtocols: [123] })),
    ).toThrow();
  });
});
