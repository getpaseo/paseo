import { compare } from "bcryptjs";
import type { WSHelloMessage } from "@getpaseo/protocol/messages";
import { OWNER_PERMISSIONS } from "./authorization/index.js";

import type { SessionAdmission } from "./websocket-server.js";

export type AdmissionFailure = "password_required" | "incorrect_password" | "throttled";

type AdmissionResolution = { admission: SessionAdmission } | { rejection: AdmissionFailure };

export async function resolveSessionAdmission(input: {
  credential: WSHelloMessage["auth"];
  passwordHash: string | undefined;

  verifyPassword?: (candidate: string) => Promise<{ ok: boolean; throttled: boolean }>;
}): Promise<AdmissionResolution> {
  const { credential, passwordHash, verifyPassword } = input;
  if (!passwordHash) {
    return {
      admission: {
        principalId: "owner",
        permissions: OWNER_PERMISSIONS,
        authMethod: "unprotected",
      },
    };
  }
  if (!credential) {
    return { rejection: "password_required" };
  }
  if (credential.kind !== "password") {
    return { rejection: "incorrect_password" };
  }
  if (verifyPassword) {
    const verification = await verifyPassword(credential.password);
    if (verification.throttled) {
      return { rejection: "throttled" };
    }
    return verification.ok
      ? {
          admission: {
            principalId: "owner",
            permissions: OWNER_PERMISSIONS,
            authMethod: "password",
          },
        }
      : { rejection: "incorrect_password" };
  }
  const ok = await compare(credential.password, passwordHash);
  return ok
    ? {
        admission: {
          principalId: "owner",
          permissions: OWNER_PERMISSIONS,
          authMethod: "password",
        },
      }
    : { rejection: "incorrect_password" };
}
