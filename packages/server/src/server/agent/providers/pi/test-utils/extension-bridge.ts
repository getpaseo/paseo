import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createTempDirSync, removeTempDirSync } from "../../../../../test-utils/temp-dir.js";
import {
  renderPiPaseoToolsExtensionBridge,
  type PiPaseoToolExtensionConfig,
} from "../host-tools.js";

export interface FakePiRegisteredTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  exposure?: string;
  namespace?: { name: string; description?: string };
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<{
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    details?: Record<string, unknown>;
    structuredContent?: unknown;
    isError?: boolean;
  }>;
}

export interface FakePiToolInfo {
  name: string;
  reachesTools?: (input: Record<string, unknown>) => "all" | readonly string[];
}

export async function loadPiExtensionBridge(
  config: PiPaseoToolExtensionConfig,
  options?: {
    existingTools?: readonly FakePiToolInfo[];
    initialActiveTools?: readonly string[];
    restoredActiveToolsBeforeSessionStart?: readonly string[];
    omitToolApi?: boolean;
    omitRegisterTool?: boolean;
  },
) {
  const dir = createTempDirSync("paseo-pi-host-tools-ext-");
  const filePath = path.join(dir, "ext.mjs");
  const source = `
export default function testExtension(pi) {
  ${renderPiPaseoToolsExtensionBridge(config)}
}
`;
  writeFileSync(filePath, source, "utf8");
  const mod = (await import(
    `${pathToFileURL(filePath).href}?t=${Date.now()}-${Math.random()}`
  )) as {
    default: (pi: Record<string, unknown>) => void;
  };

  const registeredTools: FakePiRegisteredTool[] = [];
  const listeners = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  let activeTools = [...(options?.initialActiveTools ?? ["read", "bash", "edit", "write"])];
  const setActiveCalls: string[][] = [];

  const piApi: Record<string, unknown> = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
  };

  if (!options?.omitRegisterTool) {
    piApi.registerTool = (tool: FakePiRegisteredTool) => {
      registeredTools.push(tool);
      if (tool.exposure === "direct" && !activeTools.includes(tool.name)) {
        activeTools.push(tool.name);
      }
    };
  }

  if (!options?.omitToolApi) {
    piApi.getAllTools = () => [
      ...(options?.existingTools ?? []),
      ...registeredTools.map((tool) => ({
        name: tool.name,
        exposure: tool.exposure,
        namespace: tool.namespace,
      })),
    ];
    piApi.getActiveTools = () => [...activeTools];
    piApi.setActiveTools = (names: string[]) => {
      activeTools = [...names];
      setActiveCalls.push([...names]);
    };
  }

  mod.default(piApi);
  if (options?.restoredActiveToolsBeforeSessionStart) {
    activeTools = [...options.restoredActiveToolsBeforeSessionStart];
  }

  const emit = async (event: string, payload: unknown = {}, ctx: unknown = {}) => {
    let lastResult: unknown;
    for (const handler of listeners.get(event) ?? []) {
      lastResult = await handler(payload, ctx);
    }
    return lastResult;
  };

  return {
    tempDir: dir,
    cleanup: () => removeTempDirSync(dir),
    registeredTools,
    getActiveTools: () => [...activeTools],
    setActiveCalls,
    emit,
  };
}
