import { z } from "zod";

const PageSchema = z.object({
  data: z.array(z.object({ id: z.string() }).passthrough()).optional(),
  nextCursor: z.string().nullable().optional(),
});

type RawModel = NonNullable<z.infer<typeof PageSchema>["data"]>[number];

export async function readCodexModelPages(
  request: (params: Record<string, unknown>) => Promise<unknown>,
) {
  const models = new Map<string, RawModel>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    const response = PageSchema.parse(await request(cursor ? { cursor } : {}));
    for (const model of response.data ?? []) models.set(model.id, model);
    if (!response.nextCursor) return { data: [...models.values()] };
    if (cursors.has(response.nextCursor)) throw new Error("Codex model/list repeated a cursor");
    cursors.add(response.nextCursor);
    cursor = response.nextCursor;
  }
  throw new Error("Codex model/list exceeded 100 pages");
}
