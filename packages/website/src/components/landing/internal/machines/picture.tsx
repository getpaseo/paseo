import type { CSSProperties } from "react";
import { AGENT_ICONS } from "~/components/agent-icons";
import { DRAWINGS, type Mark } from "./drawings";
import { cables, DEVICES, type Machine, SERVERS, type Street } from "./street";
import "./machines.css";

const PULSE_GAP_SECONDS = 1.7;

interface Drawn {
  street: Street;
  cables: ReadonlyArray<{ path: string; pulse: CSSProperties }>;
  machines: ReadonlyArray<{ machine: Machine; transform: string; label: CSSProperties }>;
}

/** Works out everything a street's picture needs, once. */
export function drawStreet(street: Street): Drawn {
  const { width, height, scale, places } = street;
  return {
    street,
    cables: cables(street).map((path, i) => ({
      path,
      pulse: { animationDelay: `${-i * PULSE_GAP_SECONDS}s` },
    })),
    machines: [...SERVERS, ...DEVICES].map((machine) => {
      const { at, label } = places[machine.kind];
      return {
        machine,
        transform: `translate(${at[0]} ${at[1]}) scale(${scale})`,
        label: {
          left: `${(label[0] / width) * 100}%`,
          top: `${(label[1] / height) * 100}%`,
        },
      };
    }),
  };
}

/** The drawing scales with its block. The names over it stay at reading size. */
export function StreetPicture({ drawn, className }: { drawn: Drawn; className: string }) {
  const { width, height, showsAgents } = drawn.street;
  return (
    <div className={`relative ${className}`}>
      <svg viewBox={`0 0 ${width} ${height}`} className="machines block w-full">
        {drawn.cables.map(({ path, pulse }) => (
          <g key={path}>
            <path d={path} className="machines-cable" />
            <path d={path} pathLength={100} style={pulse} className="machines-pulse" />
          </g>
        ))}
        {drawn.machines.map(({ machine, transform }) => (
          <g key={machine.name} transform={transform}>
            {DRAWINGS[machine.kind].map((mark) => (
              <MarkShape key={markKey(mark)} mark={mark} />
            ))}
          </g>
        ))}
      </svg>
      {drawn.machines.map(({ machine, label }) => (
        <MachineLabel
          key={machine.name}
          machine={machine}
          showsAgents={showsAgents}
          style={label}
        />
      ))}
    </div>
  );
}

const markKey = (mark: Mark) =>
  mark.kind === "light" ? `light ${mark.at.join(" ")}` : `${mark.kind} ${mark.path}`;

function MarkShape({ mark }: { mark: Mark }) {
  if (mark.kind === "light") {
    return (
      <circle
        cx={mark.at[0]}
        cy={mark.at[1]}
        r={1.5}
        className={`machines-light ${mark.on ? "" : "machines-light-off"}`}
      />
    );
  }
  return <path d={mark.path} className={`machines-${mark.kind}`} />;
}

function MachineLabel({
  machine,
  showsAgents,
  style,
}: {
  machine: Machine;
  showsAgents: boolean;
  style: CSSProperties;
}) {
  return (
    <div style={style} className="absolute whitespace-nowrap">
      <p className="text-[13px] leading-5 font-medium text-foreground lg:text-[15px]">
        {machine.name}
      </p>
      {showsAgents && machine.agents.length > 0 ? (
        <ul className="mt-1.5 text-sm leading-6 text-muted-foreground">
          {machine.agents.map(({ agent, task }) => {
            const Icon = AGENT_ICONS[agent];
            return (
              <li key={task} className="flex items-center gap-2">
                <Icon className="size-3.5 shrink-0" />
                {task}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
