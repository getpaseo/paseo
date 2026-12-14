import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const FindingSchema = z.object({
  path: z.string(),
  line: z.number().int().positive(),
  text: z.string(),
});

export const HeadingSchema = z.object({
  level: z.number().int().positive(),
  title: z.string(),
  line: z.number().int().positive(),
});

export type Finding = z.infer<typeof FindingSchema>;
export type Heading = z.infer<typeof HeadingSchema>;

/** The `TODO` and `FIXME` lines of a repository. */
export const findingsRpc = defineRpc({
  name: "findings.list",
  input: z.object({ cwd: z.string() }),
  output: z.object({ findings: z.array(FindingSchema) }),
});

/** The Markdown headings of a file. `path` is relative to `cwd` or absolute. */
export const outlineRpc = defineRpc({
  name: "outline.read",
  input: z.object({ cwd: z.string(), path: z.string() }),
  output: z.object({ headings: z.array(HeadingSchema) }),
});
