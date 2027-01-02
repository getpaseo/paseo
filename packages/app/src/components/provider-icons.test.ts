// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import Bot from "lucide-react-native/icons/bot";
import PackagePlus from "lucide-react-native/icons/package-plus";
import { SvgXml } from "react-native-svg";
import { afterEach, describe, expect, it } from "vitest";
import { DeepSeekIcon } from "@/components/icons/deepseek-icon";
import { providerSnapshotIcons, replaceProviderSnapshotIcons } from "@/data/provider-icons";
import { useProviderIcon, useProviderIcons, type ProviderIconComponent } from "./provider-icons";

afterEach(cleanup);

function renderIcon(Component: ProviderIconComponent) {
  if (typeof Component !== "function") throw new Error("Expected a function component");
  return (Component as (props: { size: number; color: string }) => unknown)({
    size: 18,
    color: "#123456",
  });
}

describe("useProviderIcon", () => {
  it.each(["devin", "hermes", "kiro", "antigravity", "mistral-vibe", "grok"])(
    "#7087: %s has a provider mark before a host snapshot arrives",
    (provider) => {
      const Icon = renderHook(() => useProviderIcon(provider)).result.current;
      expect(Icon).not.toBe(Bot);
      expect(Icon).not.toBe(PackagePlus);
      expect(typeof Icon).toBe("function");
    },
  );

  it.each(["dsh", "dsh-acp", "deepseek-harness", "deepseek-harness-acp"])(
    "shows the DeepSeek mark for %s unless the host supplies its own SVG",
    (provider) => {
      const { result } = renderHook(() => useProviderIcon(provider, "dsh-host"));
      expect(result.current).toBe(DeepSeekIcon);

      const svg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>';
      act(() => replaceProviderSnapshotIcons("dsh-host", [{ provider, iconSvg: svg }]));
      expect(renderIcon(result.current)).toMatchObject({ type: SvgXml, props: { xml: svg } });
    },
  );

  it.each(["dsh-custom", "deepseek", "deepseek-harness-acp-other", "my-dsh"])(
    "keeps the generic icon for %s",
    (provider) => {
      expect(renderHook(() => useProviderIcon(provider)).result.current).toBe(Bot);
    },
  );

  it("renders registered snapshot SVG metadata with the requested size and color", () => {
    const svg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>';
    replaceProviderSnapshotIcons("server-1", [{ provider: "rendered-provider", iconSvg: svg }]);

    const rendered = renderIcon(
      renderHook(() => useProviderIcon("rendered-provider", "server-1")).result.current,
    );

    expect(rendered).toMatchObject({
      type: SvgXml,
      props: { xml: svg, width: 18, height: 18, color: "#123456" },
    });
  });

  it("uses the normal Bot fallback without snapshot SVG metadata", () => {
    replaceProviderSnapshotIcons("server-1", [{ provider: "plain-provider" }]);

    expect(renderHook(() => useProviderIcon("plain-provider", "server-1")).result.current).toBe(
      Bot,
    );
  });
});

it("updates a mounted consumer when the plugin snapshot arrives after mount", () => {
  const serverId = "cold-reload-host";
  const provider = "plugin-provider";
  const svg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>';
  replaceProviderSnapshotIcons(serverId, []);
  const { result, unmount } = renderHook(() => useProviderIcon(provider, serverId));
  expect(result.current).toBe(Bot);
  act(() => replaceProviderSnapshotIcons(serverId, [{ provider, iconSvg: svg }]));
  expect(renderIcon(result.current)).toMatchObject({
    type: SvgXml,
    props: { xml: svg, width: 18, height: 18, color: "#123456" },
  });
  unmount();
});

it("keeps host SVGs isolated, updates replacements, and clears removed icons", () => {
  const provider = "shared-plugin-provider";
  const firstSvg = '<svg id="first" />';
  const secondSvg = '<svg id="second" />';
  replaceProviderSnapshotIcons("first-host", [{ provider, iconSvg: firstSvg }]);
  replaceProviderSnapshotIcons("second-host", [{ provider, iconSvg: secondSvg }]);
  const first = renderHook(() => useProviderIcon(provider, "first-host"));
  const second = renderHook(() => useProviderIcon(provider, "second-host"));
  const firstIcon = first.result.current;
  expect(renderIcon(firstIcon)).toMatchObject({ props: { xml: firstSvg } });
  expect(renderIcon(second.result.current)).toMatchObject({ props: { xml: secondSvg } });
  act(() => replaceProviderSnapshotIcons("second-host", [{ provider, iconSvg: firstSvg }]));
  expect(renderIcon(second.result.current)).toMatchObject({ props: { xml: firstSvg } });
  expect(first.result.current).toBe(firstIcon);
  act(() => replaceProviderSnapshotIcons("second-host", []));
  expect(second.result.current).toBe(Bot);
  expect(first.result.current).toBe(firstIcon);
});

it("updates collection consumers when their host snapshot arrives", () => {
  const serverId = "collection-host";
  const provider = "collection-plugin-provider";
  const svg = '<svg id="collection" />';
  replaceProviderSnapshotIcons(serverId, []);
  const { result } = renderHook(() => useProviderIcons(serverId));
  expect(result.current(provider)).toBe(Bot);
  act(() => replaceProviderSnapshotIcons(serverId, [{ provider, iconSvg: svg }]));
  expect(renderIcon(result.current(provider))).toMatchObject({ props: { xml: svg } });
});

it("keeps the stored icon reference when a snapshot repeats the same base provider", () => {
  replaceProviderSnapshotIcons("repeat", [{ provider: "claude-work", extends: "claude" }]);
  const first = providerSnapshotIcons.getState().get("repeat")?.get("claude-work");

  replaceProviderSnapshotIcons("repeat", [{ provider: "claude-work", extends: "claude" }]);
  expect(providerSnapshotIcons.getState().get("repeat")?.get("claude-work")).toBe(first);

  replaceProviderSnapshotIcons("repeat", [{ provider: "claude-work", extends: "codex" }]);
  expect(providerSnapshotIcons.getState().get("repeat")?.get("claude-work")).toEqual({
    extends: "codex",
  });
});

it("resolves derived built-in and plugin icons per host while giving custom iconSvg precedence", () => {
  const customSvg = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" /></svg>';
  const pluginSvg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>';
  const builtinClaude = renderHook(() => useProviderIcon("claude")).result.current;

  act(() => {
    replaceProviderSnapshotIcons("work", [
      { provider: "claude-work", extends: "claude" },
      { provider: "claude-zai", extends: "claude", iconSvg: customSvg },
      { provider: "muse-work", extends: "muse", iconSvg: pluginSvg },
      { provider: "legacy-derived" },
    ]);
    replaceProviderSnapshotIcons("other", []);
  });

  expect(renderHook(() => useProviderIcon("claude-work", "work")).result.current).toBe(
    builtinClaude,
  );
  expect(renderHook(() => useProviderIcons("work")).result.current("claude-work")).toBe(
    builtinClaude,
  );
  expect(renderHook(() => useProviderIcon("claude-work", "other")).result.current).toBe(Bot);
  expect(renderHook(() => useProviderIcon("legacy-derived", "work")).result.current).toBe(Bot);

  expect(
    renderIcon(renderHook(() => useProviderIcon("claude-zai", "work")).result.current),
  ).toMatchObject({ type: SvgXml, props: { xml: customSvg } });
  expect(
    renderIcon(renderHook(() => useProviderIcons("work")).result.current("claude-zai")),
  ).toMatchObject({ type: SvgXml, props: { xml: customSvg } });

  expect(
    renderIcon(renderHook(() => useProviderIcon("muse-work", "work")).result.current),
  ).toMatchObject({ type: SvgXml, props: { xml: pluginSvg } });
  expect(
    renderIcon(renderHook(() => useProviderIcons("work")).result.current("muse-work")),
  ).toMatchObject({ type: SvgXml, props: { xml: pluginSvg } });
});
