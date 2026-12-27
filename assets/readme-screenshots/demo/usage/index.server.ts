// Fixed usage figures for the sidebar, the same ones the homepage shows.
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const HOUR = 3_600_000;
const inputSchema = z.object({ source: z.string() });

const SOURCES = [
  { id: "claude", label: "Claude Code", icon: "claude.svg", window: "5h", usedPct: 36, hours: 5 },
  { id: "codex", label: "Codex", icon: "codex.svg", window: "5h", usedPct: 62, hours: 5 },
];

export default function contribute(server: PluginServerContext) {
  for (const source of SOURCES) {
    server.registerUsageSource({
      id: source.id,
      label: source.label,
      icon: source.icon,
      provider: source.id,
      providers: [source.id],
      input: inputSchema,
      discover: async () => [
        { key: "demo", provider: source.id, harness: source.label, input: { source: source.id } },
      ],
      fetch: async () => ({
        status: "available",
        windows: [
          {
            id: source.window,
            label: "5 hours",
            shortLabel: source.window,
            summary: true,
            usedPct: source.usedPct,
            durationSeconds: source.hours * 3600,
            resetsAt: new Date(Date.now() + 2 * HOUR).toISOString(),
          },
        ],
      }),
    });
  }
  return () => {};
}
