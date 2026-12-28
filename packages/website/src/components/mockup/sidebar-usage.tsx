import { AGENT_ICONS } from "../agent-icons";

const sources = (
  [
    { provider: "claude-code", percent: 36, period: "5h" },
    { provider: "codex", percent: 62, period: "5h" },
    { provider: "antigravity", percent: 24, period: "wk" },
  ] as const
).map(({ provider, percent, period }) => ({
  provider,
  percent,
  period,
  fill: { width: `${percent}%` },
}));

export function SidebarUsage({ meters = false }: { meters?: boolean }) {
  return (
    <div className="flex w-full items-center gap-[12px] text-[12px] leading-[16px] whitespace-nowrap text-mock-fg tabular-nums">
      {sources.map(({ provider, percent, period, fill }) => {
        const Icon = AGENT_ICONS[provider];
        return (
          <span key={provider} className={`flex items-center gap-[6px] ${meters ? "grow" : ""}`}>
            <Icon className="size-[14px] text-mock-fg-muted" />
            {meters && (
              <span className="h-[6px] flex-1 rounded-full bg-mock-surface3">
                <span className="block h-full rounded-full bg-mock-surface4" style={fill} />
              </span>
            )}
            <span>
              {percent}% <span className="text-mock-fg-muted">{period}</span>
            </span>
          </span>
        );
      })}
    </div>
  );
}
