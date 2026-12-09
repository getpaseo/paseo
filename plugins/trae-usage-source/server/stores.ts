import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export interface TraeLogin {
  accessToken: string;
  expiresAt: string | null;
  userId: string;
  userName?: string;
  tenantName?: string;
  accountApiHost: string;
}

export function resolveTraeHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.TRAECLI_HOME;
  return configured ? configured : join(homedir(), ".trae", "cli");
}

const authSchema = z.object({
  trae: z.object({
    access_token: z.string().min(1),
    user_id: z.union([z.string().min(1), z.number()]),
    expires_at: z.string().nullish(),
    user_name: z.string().optional(),
    tenant: z.object({ tenant_name: z.string().optional() }).optional(),
    endpoints: z.object({ account_api_host: z.string().min(1) }).optional(),
  }),
});

export async function readTraeLogin(home: string): Promise<TraeLogin | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(home, "auth.json"), "utf8"));
  } catch {
    return null;
  }
  const parsed = authSchema.safeParse(raw);
  if (!parsed.success) return null;
  const trae = parsed.data.trae;
  // account_api_host is required for a usable login; without it the read is null.
  const accountApiHost = trae.endpoints?.account_api_host;
  if (!accountApiHost) return null;
  return {
    accessToken: trae.access_token,
    expiresAt: trae.expires_at ?? null,
    userId: String(trae.user_id),
    userName: trae.user_name,
    tenantName: trae.tenant?.tenant_name,
    accountApiHost,
  };
}
