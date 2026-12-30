import { describe, expect, it } from "vitest";
import { CLIENT_CAPS } from "./client-capabilities.js";
import {
  DaemonSessionSummarySchema,
  KNOWN_HELLO_REJECTED_REASONS,
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  WSHelloMessageSchema,
  WSInboundMessageSchema,
  WSOutboundMessageSchema,
} from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

describe("daemon accounts & device auth protocol schemas", () => {
  it("exposes device_auth capability and accepts optional device/invite fields on WSHelloMessageSchema", () => {
    expect(CLIENT_CAPS.deviceAuth).toBe("device_auth");

    const parsed = WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "cid_1",
      clientType: "cli",
      protocolVersion: 1,
      device: {
        alg: "ed25519",
        publicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        label: "Mo's MacBook",
      },
      invite: "inv_secret_token",
      capabilities: {
        [CLIENT_CAPS.deviceAuth]: true,
      },
    });
    expect(parsed.device).toEqual({
      alg: "ed25519",
      publicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      label: "Mo's MacBook",
    });
    expect(parsed.invite).toBe("inv_secret_token");

    // Older hellos without device or invite remain valid, and auth union stays unchanged
    expect(
      WSHelloMessageSchema.safeParse({
        type: "hello",
        clientId: "cid_legacy",
        clientType: "cli",
        protocolVersion: 1,
        auth: { kind: "password", password: "secret" },
      }).success,
    ).toBe(true);
    expect(
      WSHelloMessageSchema.safeParse({
        type: "hello",
        clientId: "cid_bad_auth",
        clientType: "cli",
        protocolVersion: 1,
        auth: { kind: "device" },
      }).success,
    ).toBe(false);
  });

  it("validates hello.challenge and hello.proof wire frames in Zod and AOT", () => {
    const challenge = {
      type: "hello.challenge",
      nonce: "bm9uY2U=",
      daemonPublicKeyB64: "ZGFlbW9uLXB1YmtleQ==",
    };
    expect(WSOutboundMessageSchema.safeParse(challenge).success).toBe(true);
    expect(validateWSOutboundMessage(challenge).success).toBe(true);

    const challengeWithServerId = {
      ...challenge,
      serverId: "srv_test",
    };
    expect(WSOutboundMessageSchema.safeParse(challengeWithServerId).success).toBe(true);
    expect(validateWSOutboundMessage(challengeWithServerId).success).toBe(true);

    const proof = {
      type: "hello.proof",
      alg: "ed25519",
      signatureB64: "c2lnbmF0dXJl",
    };
    expect(WSInboundMessageSchema.safeParse(proof).success).toBe(true);
  });

  it("includes new rejection reasons in KNOWN_HELLO_REJECTED_REASONS", () => {
    expect(KNOWN_HELLO_REJECTED_REASONS).toEqual(
      expect.arrayContaining([
        "password_required",
        "incorrect_password",
        "incompatible_protocol",
        "auth_required",
        "invalid_credential",
        "invalid_invite",
        "invite_expired",
        "account_revoked",
      ]),
    );
  });

  it("accepts currentAccount and features.daemonAccounts on ServerInfoStatusPayloadSchema", () => {
    const parsed = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv_test",
      currentAccount: {
        id: "acc_123",
        label: "Alex",
        avatarRevision: "custom:abc123",
      },
      features: {
        daemonAccounts: true,
      },
    });
    expect(parsed.currentAccount).toEqual({
      id: "acc_123",
      label: "Alex",
      avatarRevision: "custom:abc123",
    });
    expect(parsed.features?.daemonAccounts).toBe(true);
  });

  it("accepts optional account fields on DaemonSessionSummarySchema", () => {
    const summary = DaemonSessionSummarySchema.parse({
      sessionId: "sess_1",
      principalId: "acc_123",
      accountId: "acc_123",
      accountLabel: "Alex",
      credentialId: "cred_456",
      isCurrentSession: true,
      name: "Alex's MacBook",
      platform: "macos",
      clientType: "cli",
      appVersion: "0.24.0",
      transport: "direct",
      permissions: ["workspace.read"],
      connectedAt: "2026-12-18T00:00:00.000Z",
      socketCount: 1,
    });
    expect(summary.accountId).toBe("acc_123");
    expect(summary.accountLabel).toBe("Alex");
    expect(summary.credentialId).toBe("cred_456");
  });

  it("accepts user_message.author in timeline items via Zod and AOT", () => {
    const envelope = {
      type: "session",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-1",
          timestamp: "2026-12-18T00:00:00.000Z",
          event: {
            type: "timeline",
            provider: "claude",
            item: {
              type: "user_message",
              text: "Hello team",
              author: {
                accountId: "acc_alex",
                label: "Alex",
                avatarRevision: "custom:deadbeef",
              },
            },
          },
        },
      },
    };
    const zodParsed = WSOutboundMessageSchema.parse(envelope);
    expect(zodParsed).toMatchObject({
      type: "session",
      message: {
        type: "agent_stream",
        payload: {
          event: {
            item: {
              type: "user_message",
              author: {
                accountId: "acc_alex",
                label: "Alex",
                avatarRevision: "custom:deadbeef",
              },
            },
          },
        },
      },
    });
    expect(validateWSOutboundMessage(envelope).success).toBe(true);
  });

  it("accepts a plugin author stamp and still accepts stamps without kind", () => {
    const makeEnvelope = (author: Record<string, unknown>) => ({
      type: "session",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-1",
          timestamp: "2026-12-18T00:00:00.000Z",
          event: {
            type: "timeline",
            provider: "claude",
            item: { type: "user_message", text: "Hello", author },
          },
        },
      },
    });
    const plugin = WSOutboundMessageSchema.parse(
      makeEnvelope({
        accountId: "plugin:paseo-duplex-voice",
        label: "Duplex Voice",
        avatarRevision: null,
        kind: "plugin",
        pluginId: "paseo-duplex-voice",
      }),
    );
    expect(plugin).toMatchObject({
      message: {
        payload: {
          event: {
            item: {
              author: { kind: "plugin", pluginId: "paseo-duplex-voice" },
            },
          },
        },
      },
    });
    expect(
      WSOutboundMessageSchema.parse(
        makeEnvelope({ accountId: "owner", label: "Owner", avatarRevision: null }),
      ),
    ).toBeTruthy();
  });

  it("validates all access.* request, response, and event schemas", () => {
    const inboundRequests = [
      { type: "access.status.get.request", requestId: "r1" },
      {
        type: "access.policy.set.request",
        requestId: "r2",
        mode: "protected",
        relayRequiresAuth: true,
      },
      { type: "access.accounts.list.request", requestId: "r3", observe: true },
      {
        type: "access.account.update.request",
        requestId: "r4",
        accountId: "acc_alex",
        label: "Alex M.",
        permissions: ["workspace.read", "workspace.write"],
      },
      {
        type: "access.account.avatar.set.request",
        requestId: "r5",
        source: { type: "default" },
      },
      {
        type: "access.account.avatar.set.request",
        requestId: "r6",
        accountId: "acc_alex",
        source: { type: "upload", data: "AAAA" },
      },
      {
        type: "access.account.avatar.get.request",
        requestId: "r7",
        accountId: "acc_alex",
      },
      {
        type: "access.account.revoke.request",
        requestId: "r8",
        accountId: "acc_alex",
      },
      {
        type: "access.credential.revoke.request",
        requestId: "r9",
        credentialId: "cred_1",
      },
      {
        type: "access.invitation.create.request",
        requestId: "r10",
        targetKind: "new_account",
        targetLabel: "Alex",
        targetPermissions: ["workspace.read", "workspace.write"],
        expiresInMs: 600_000,
      },
      { type: "access.invitation.list.request", requestId: "r11" },
      {
        type: "access.invitation.revoke.request",
        requestId: "r12",
        invitationId: "inv_1",
      },
      {
        type: "access.account.upsert_external.request",
        requestId: "r13",
        provider: "okta",
        subject: "sub_alex",
        label: "Alex",
        service: false,
        permissions: ["workspace.read", "workspace.write"],
        metadata: { unixUser: "alex" },
        allowReactivate: false,
      },
      {
        type: "access.session.evict.request",
        requestId: "r14",
        accountId: "acc_alex",
      },
      {
        type: "access.session.evict.request",
        requestId: "r15",
        sessionId: "sess_1",
      },
      {
        type: "access.session.set_scope.request",
        requestId: "r16",
        sessionId: "sess_1",
        scope: { projectIds: ["p1"], workspaceIds: [], pathPrefixes: ["/repo/a"] },
      },
      {
        type: "access.session.set_scope.request",
        requestId: "r17",
        sessionId: "sess_1",
        scope: null,
      },
    ];

    for (const req of inboundRequests) {
      expect(SessionInboundMessageSchema.safeParse(req).success, req.type).toBe(true);
    }

    const avatarUpload = (data: string) => ({
      type: "access.account.avatar.set.request",
      requestId: "r-avatar",
      source: { type: "upload", data },
    });
    expect(
      SessionInboundMessageSchema.safeParse(avatarUpload("A".repeat(720_000))).success,
      "upload at the cap",
    ).toBe(true);
    expect(
      SessionInboundMessageSchema.safeParse(avatarUpload("A".repeat(720_001))).success,
      "upload over the cap",
    ).toBe(false);

    const accountEntry = {
      id: "acc_alex",
      service: false,
      label: "Alex",
      avatarRevision: null,
      permissions: ["workspace.read", "workspace.write"],
      metadata: { unixUser: "alex", groups: ["eng"] },
      createdAt: "2026-12-18T00:00:00.000Z",
      credentials: [
        {
          id: "cred_1",
          accountId: "acc_alex",
          alg: "ed25519",
          publicKeyB64: "AAAA",
          label: "Alex's MacBook",
          clientType: "cli",
          createdAt: "2026-12-18T00:00:00.000Z",
          lastUsedAt: "2026-12-18T00:00:00.000Z",
          revokedAt: null,
        },
      ],
    };
    const invitationEntry = {
      id: "inv_1",
      targetKind: "new_account",
      targetAccountId: null,
      targetLabel: "Alex",
      targetPermissions: ["workspace.read", "workspace.write"],
      expiresAt: "2026-12-18T01:00:00.000Z",
      createdByAccountId: "owner",
      createdAt: "2026-12-18T00:00:00.000Z",
    };

    const outboundMessages = [
      {
        type: "access.status.get.response",
        payload: {
          requestId: "r1",
          policy: {
            mode: "open",
            relayRequiresAuth: false,
            updatedAt: "2026-12-18T00:00:00.000Z",
          },
          currentAccount: {
            id: "owner",
            service: false,
            label: "Owner",
            avatarRevision: null,
            permissions: ["access.manage", "daemon.manage"],
          },
        },
      },
      {
        type: "access.policy.set.response",
        payload: {
          requestId: "r2",
          policy: {
            mode: "protected",
            relayRequiresAuth: true,
            updatedAt: "2026-12-18T00:00:00.000Z",
          },
          enrolledCredentialId: "cred_owner_1",
          disconnectedSessionCount: 1,
        },
      },
      {
        type: "access.accounts.list.response",
        payload: {
          requestId: "r3",
          subscriptionId: "sub_1",
          accounts: [accountEntry],
          invitations: [invitationEntry],
        },
      },
      {
        type: "access.accounts.changed",
        payload: {
          subscriptionId: "sub_1",
          accounts: [{ id: "acc_alex", service: true, label: "Alex", avatarRevision: null }],
        },
      },
      {
        type: "access.account.update.response",
        payload: { requestId: "r4", account: accountEntry },
      },
      {
        type: "access.account.avatar.set.response",
        payload: { requestId: "r5", accountId: "owner", avatarRevision: null },
      },
      {
        type: "access.account.avatar.get.response",
        payload: {
          requestId: "r7",
          accountId: "acc_alex",
          avatarRevision: "custom:123",
          avatar: { data: "AAAA", mimeType: "image/png" },
        },
      },
      {
        type: "access.account.revoke.response",
        payload: { requestId: "r8", accountId: "acc_alex", revoked: true },
      },
      {
        type: "access.credential.revoke.response",
        payload: { requestId: "r9", credentialId: "cred_1", revoked: true },
      },
      {
        type: "access.invitation.create.response",
        payload: { requestId: "r10", invitation: invitationEntry, token: "tok_secret" },
      },
      {
        type: "access.invitation.list.response",
        payload: { requestId: "r11", invitations: [invitationEntry] },
      },
      {
        type: "access.invitation.revoke.response",
        payload: { requestId: "r12", invitationId: "inv_1", revoked: true },
      },
      {
        type: "access.account.upsert_external.response",
        payload: { requestId: "r13", account: accountEntry },
      },
      {
        type: "access.session.evict.response",
        payload: { requestId: "r14", evicted: 2 },
      },
      {
        type: "access.session.set_scope.response",
        payload: {
          requestId: "r15",
          sessionId: "sess_1",
          updated: true,
          scope: { projectIds: ["p1"], pathPrefixes: ["/repo/a"] },
        },
      },
      {
        type: "access.session.set_scope.response",
        payload: {
          requestId: "r16",
          sessionId: "sess_1",
          updated: true,
          scope: null,
        },
      },
    ];

    for (const msg of outboundMessages) {
      expect(SessionOutboundMessageSchema.safeParse(msg).success, msg.type).toBe(true);
      expect(validateWSOutboundMessage({ type: "session", message: msg }).success, msg.type).toBe(
        true,
      );
    }
  });
});
