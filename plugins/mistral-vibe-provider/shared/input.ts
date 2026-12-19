import { z } from "zod";

/** Where Vibe's login lives. Env and Keychain are fixed places; only the `.env` path varies. */
export const inputSchema = z.discriminatedUnion("store", [
  z.object({ store: z.literal("env") }).strict(),
  z.object({ store: z.literal("keychain") }).strict(),
  z.object({ store: z.literal("dotenv"), path: z.string().min(1) }).strict(),
]);
export type UsageInput = z.infer<typeof inputSchema>;
