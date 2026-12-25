import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const worktree = z.object({
  id: z.string(),
  name: z.string(),
  root: z.string(),
  activity: z.string().nullable(),
  busy: z.boolean(),
  reviewOnly: z.boolean(),
});
export const list = defineRpc({
  name: "storage.list",
  input: z.object({}),
  output: z.array(worktree),
});
const request = z.object({ id: z.string() });
export const measure = defineRpc({
  name: "storage.measure",
  input: request,
  output: z.object({
    bytes: z.number(),
    folders: z.array(z.object({ name: z.string(), bytes: z.number() })),
    dependencies: z.number(),
    identity: z.string().nullable(),
  }),
});
export const reclaim = defineRpc({
  name: "storage.reclaim",
  input: request.extend({ identity: z.string() }),
  output: z.object({ removed: z.boolean() }),
});
