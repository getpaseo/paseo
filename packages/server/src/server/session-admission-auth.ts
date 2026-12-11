import { compare } from "bcryptjs";
import type { WSHelloMessage } from "@getpaseo/protocol/messages";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import { matchesLocalCredential } from "./local-credential.js";
import type { SessionAdmission } from "./websocket-server.js";

export type AdmissionFailure = "password_required" | "incorrect_password" | "throttled";

type AdmissionResolution = { admission: SessionAdmission } | { rejection: AdmissionFailure };

export async function resolveSessionAdmission(input: {
  credential: WSHelloMessage["auth"];
  passwordHash: string | undefined;
  localCredential: string | null;
  allowLocalCredential: boolean;
  verifyPassword?: (candidate: string) => Promise<{ ok: boolean; throttled: boolean }>;
}): Promise<AdmissionResolution> {
  const { credential, passwordHash, localCredential, allowLocalCredential, verifyPassword } = input;
  // Check localCredential before returning early on !passwordHash so local desktop
  // and CLI sessions connected before a password exists carry authMethod: "local_credential".
  if (credential?.kind === "localCredential") {
    if (!allowLocalCredential) {
      return { rejection: "incorrect_password" };
    }
    if (localCredential && matchesLocalCredential(localCredential, credential.token)) {
      return {
        admission: {
          principalId: "owner",
          permissions: OWNER_PERMISSIONS,
          authMethod: "local_credential",
        },
      };
    }
    if (passwordHash) {
      return { rejection: "incorrect_password" };
    }
  }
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
