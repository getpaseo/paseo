import { setImmediate as waitForCommandContinuations } from "node:timers/promises";
import { Command } from "commander";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
} from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import { render } from "../../output/render.js";
import { createAllowCommand } from "./allow.js";
import { createDenyCommand } from "./deny.js";
import { createPermitCommand } from "./index.js";
import { resolvePermission, type PermitClient } from "./respond.js";

const agentId = "2d85f428-fdaf-4d98-906f-c583de2b805f";
const requests: AgentPermissionRequest[] = [
  {
    id: "permission-write",
    provider: "codex",
    name: "CodexBash",
    kind: "tool",
  },
  { id: "permission-edit", provider: "codex", name: "CodexBash", kind: "tool" },
];

class PermissionClient implements PermitClient {
  readonly pending = [...requests];
  readonly responses = new Map<string, AgentPermissionResponse>();
  closed = false;
  private notifyReceived = () => {};
  private readonly confirmations = new Map<
    string,
    {
      resolve: () => void;
      reject: (error: Error) => void;
    }
  >();

  async fetchAgent() {
    return { agent: { id: agentId, pendingPermissions: this.pending } };
  }

  async respondToPermission(
    _agentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ) {
    this.responses.set(requestId, response);
    this.notifyReceived();
  }

  async respondToPermissionAndWait(
    responseAgentId: string,
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<void> {
    const confirmation = new Promise<void>((resolve, reject) => {
      this.confirmations.set(requestId, { resolve, reject });
    });
    await this.respondToPermission(responseAgentId, requestId, response);
    await confirmation;
  }

  async close() {
    this.closed = true;
  }

  async waitForResponses(count: number) {
    while (this.responses.size < count) {
      await new Promise<void>((resolve) => {
        this.notifyReceived = resolve;
      });
    }
  }

  confirm(requestId: string) {
    const confirmation = this.confirmations.get(requestId);
    if (!confirmation) throw new Error(`No confirmation waiter: ${requestId}`);
    this.pending.splice(
      this.pending.findIndex((request) => request.id === requestId),
      1,
    );
    confirmation.resolve();
  }

  fail(requestId: string, error: Error) {
    const confirmation = this.confirmations.get(requestId);
    if (!confirmation) throw new Error(`No confirmation waiter: ${requestId}`);
    confirmation.reject(error);
  }
}

const options = {
  daemonTarget: { kind: "endpoint" as const, host: "test.invalid" },
};
const actions = [
  { name: "allow", create: createAllowCommand, result: "allowed" },
  { name: "deny", create: createDenyCommand, result: "denied" },
];
for (const action of actions) {
  describe(`permit ${action.name}`, () => {
    it("requires a request ID or --all before connecting", async () => {
      const runCommand = action.create(async () => {
        throw new Error("Unexpected daemon connection");
      });

      await expect(runCommand(agentId, undefined, options, new Command())).rejects.toEqual({
        code: "MISSING_ARGUMENT",
        message: "Request ID is required unless --all is specified",
        details: `Usage: paseo permit ${action.name} <agent> <req_id> or paseo permit ${action.name} <agent> --all`,
      });
    });

    it.each(["", "   "])(
      "rejects blank request ID %j without --all before connecting",
      async (blankId) => {
        const runCommand = action.create(async () => {
          throw new Error("Unexpected daemon connection");
        });

        await expect(runCommand(agentId, blankId, options, new Command())).rejects.toEqual({
          code: "MISSING_ARGUMENT",
          message: "Request ID is required unless --all is specified",
          details: `Usage: paseo permit ${action.name} <agent> <req_id> or paseo permit ${action.name} <agent> --all`,
        });
      },
    );

    it("rejects passing both a request ID and --all before connecting", async () => {
      const runCommand = action.create(async () => {
        throw new Error("Unexpected daemon connection");
      });

      await expect(
        runCommand(agentId, requests[0].id, { ...options, all: true }, new Command()),
      ).rejects.toEqual({
        code: "INVALID_OPTIONS",
        message: "Specify either a request ID or --all, not both",
        details: `Usage: paseo permit ${action.name} <agent> <req_id> or paseo permit ${action.name} <agent> --all`,
      });
    });

    it("prefers an exact match over an earlier longer prefix match", async () => {
      const client = new PermissionClient();
      const longer: AgentPermissionRequest = {
        id: "permission-edit-more",
        provider: "codex",
        name: "CodexBash",
        kind: "tool",
      };
      const exact: AgentPermissionRequest = {
        id: "permission-edit",
        provider: "codex",
        name: "CodexBash",
        kind: "tool",
      };
      client.pending.splice(0, client.pending.length, longer, exact);

      const command = action.create(async () => client)(agentId, exact.id, options, new Command());
      await Promise.race([client.waitForResponses(1), command]);
      expect([...client.responses.keys()]).toEqual([exact.id]);
      client.confirm(exact.id);
      const result = await command;
      expect(result.data.map((item) => item.requestId)).toEqual([exact.id]);
      expect(client.pending).toEqual([longer]);
      expect(client.closed).toBe(true);
    });

    it("resolves a unique trimmed prefix match", async () => {
      const client = new PermissionClient();
      const command = action.create(async () => client)(
        agentId,
        "  permission-w  ",
        options,
        new Command(),
      );
      await Promise.race([client.waitForResponses(1), command]);
      expect([...client.responses.keys()]).toEqual([requests[0].id]);
      client.confirm(requests[0].id);
      const result = await command;
      expect(result.data.map((item) => item.requestId)).toEqual([requests[0].id]);
      expect(client.closed).toBe(true);
    });

    it("rejects an ambiguous prefix without sending any response", async () => {
      const client = new PermissionClient();
      const unrelated: AgentPermissionRequest = {
        id: "other-request",
        provider: "codex",
        name: "CodexBash",
        kind: "tool",
      };
      client.pending.push(unrelated);

      const runCommand = action.create(async () => client);
      await expect(runCommand(agentId, "permission-", options, new Command())).rejects.toEqual({
        code: "AMBIGUOUS_PERMISSION",
        message: "Ambiguous permission request ID: permission-",
        details: `Matching requests: ${requests[0].id}, ${requests[1].id}`,
      });
      expect(client.responses.size).toBe(0);
      expect(client.pending).toEqual([...requests, unrelated]);
      expect(client.closed).toBe(true);
    });

    it("lists full available request IDs when not found", async () => {
      const client = new PermissionClient();
      const runCommand = action.create(async () => client);

      await expect(runCommand(agentId, "missing-id", options, new Command())).rejects.toEqual({
        code: "PERMISSION_NOT_FOUND",
        message: "Permission request not found: missing-id",
        details: `Available requests: ${requests[0].id}, ${requests[1].id}`,
      });
      expect(client.responses.size).toBe(0);
      expect(client.closed).toBe(true);
    });

    it("documents unique prefix support in --help", () => {
      const permit = createPermitCommand();
      const subcommand = permit.commands.find((cmd) => cmd.name() === action.name);
      expect(subcommand?.helpInformation()).toContain(
        "Permission request ID or unique prefix (optional if --all)",
      );
    });

    it("waits for confirmation when given a request ID", async () => {
      const client = new PermissionClient();
      let completed = false;
      const command = action.create(async () => client)(
        agentId,
        requests[0].id,
        options,
        new Command(),
      );
      void command.then(
        () => (completed = true),
        () => false,
      );
      await client.waitForResponses(1);
      await waitForCommandContinuations();
      expect(completed).toBe(false);
      expect(client.closed).toBe(false);
      expect(client.pending).toEqual(requests);
      client.confirm(requests[0].id);
      const result = await command;
      expect(result.data).toEqual([
        {
          requestId: requests[0].id,
          agentId,
          agentShortId: agentId.slice(0, 7),
          name: "CodexBash",
          result: action.result,
        },
      ]);
      expect(client.responses.get(requests[0].id)).toEqual({ behavior: action.name });
      expect(render(result, { format: "table", noColor: true })).toContain(requests[0].id);
      expect(client.closed).toBe(true);
      expect(client.pending).toEqual([requests[1]]);
    });

    it("waits for every confirmation with --all", async () => {
      const client = new PermissionClient();
      let completed = false;
      const command = action.create(async () => client)(
        agentId,
        undefined,
        { ...options, all: true },
        new Command(),
      );
      void command.then(
        () => (completed = true),
        () => false,
      );
      await client.waitForResponses(2);
      client.confirm(requests[0].id);
      // Wait beyond the first reply's promise continuations while withholding the second.
      await waitForCommandContinuations();
      expect(completed).toBe(false);
      expect(client.closed).toBe(false);
      client.confirm(requests[1].id);
      const result = await command;
      expect(result.data.map((item) => item.result)).toEqual([action.result, action.result]);
      expect(client.responses.get(requests[0].id)).toEqual({ behavior: action.name });
      expect(client.responses.get(requests[1].id)).toEqual({ behavior: action.name });
      expect(client.closed).toBe(true);
      expect(client.pending).toEqual([]);
    });

    it("rejects an unconfirmed response without returning success", async () => {
      const client = new PermissionClient();
      const command = action.create(async () => client)(
        agentId,
        requests[0].id,
        options,
        new Command(),
      );
      const failure = expect(command).rejects.toMatchObject({
        code: "PERMISSION_RESPONSE_UNCONFIRMED",
        message: expect.stringContaining(requests[0].id),
        details: 'Use "paseo permit ls" to check whether the request is still pending',
      });
      await client.waitForResponses(1);
      client.fail(requests[0].id, new Error("Timeout waiting for message (15000ms)"));
      await failure;
      expect(client.closed).toBe(true);
      expect(client.pending).toEqual(requests);
    });
  });
}

describe("resolvePermission", () => {
  it.each(["", "   "])("rejects blank request ID %j even with one pending request", (blankId) => {
    expect(() => resolvePermission([requests[0]], blankId)).toThrowError(
      expect.objectContaining({ code: "MISSING_ARGUMENT" }),
    );
  });
});
