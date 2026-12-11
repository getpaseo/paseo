import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { View } from "react-native";
import { beforeEach, expect, it, vi } from "vitest";
import { AttachmentLabel, AttachmentPill } from "@/components/attachment-pill";
import { composerMinInputHeight } from "@/constants/presentation";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ComposerInputPresentation } from "../input/presentation";
import { ComposerAttachmentTray } from "./tray";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const FILE_NAMES = Array.from({ length: 5 }, (_, i) => `data_cached_2026-12-10T07-30-0${i}.csv`);
const TOOLBAR_HEIGHT = 32;
// The compact composer's cap from the dock at a phone viewport with the keyboard open.
const CAP = 147;

const wrapperStyle = {
  flexShrink: 1,
  flexDirection: "column",
  gap: 12,
  padding: 8,
} as const;
const capStyle = { width: 360, maxHeight: CAP };
const textStyle = { height: composerMinInputHeight };
const toolbarStyle = { height: TOOLBAR_HEIGHT };
const noop = () => {};

const text = <View testID="text" style={textStyle} />;
const toolbar = <View testID="toolbar" style={toolbarStyle} />;
const tray = (
  <ComposerAttachmentTray>
    {FILE_NAMES.map((name) => (
      <AttachmentPill
        key={name}
        onOpen={noop}
        onRemove={noop}
        openAccessibilityLabel={`Open ${name}`}
        removeAccessibilityLabel={`Remove ${name}`}
      >
        <AttachmentLabel title={name} subtitle="CSV" />
      </AttachmentPill>
    ))}
  </ComposerAttachmentTray>
);

function Composer() {
  return (
    <View testID="cap" style={capStyle}>
      <ComposerInputPresentation
        fullscreen={false}
        controlSizing="touch"
        surface={text}
        toolbar={toolbar}
        send={null}
        error={null}
        onExit={noop}
        inputWrapperRef={null}
        inputWrapperStyle={wrapperStyle}
        inputPointerEvents="auto"
        attachmentSlot={tray}
        showFullscreenButton={false}
        onEnter={noop}
        overlay={null}
      />
    </View>
  );
}

it("keeps the text and toolbar inside the capped composer when the attachments overflow it", () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        <CoreRegistriesProvider>
          <Composer />
        </CoreRegistriesProvider>,
      ),
    );
    const bounds = (testId: string) =>
      container
        .querySelector(
          testId === "remove-first"
            ? `[aria-label="Remove ${FILE_NAMES[0]}"]`
            : `[data-testid="${testId}"]`,
        )!
        .getBoundingClientRect();
    const cap = bounds("cap");
    const toolbarBounds = bounds("toolbar");
    const textBounds = bounds("text");

    expect(toolbarBounds.bottom).toBeLessThanOrEqual(cap.bottom);
    expect(textBounds.height).toBeGreaterThanOrEqual(composerMinInputHeight);

    // The remove button overhangs its pill's corner, so the tray must not clip it.
    const remove = bounds(`remove-first`);
    const trayBounds = bounds("composer-attachment-tray");
    expect(remove.left).toBeGreaterThanOrEqual(trayBounds.left);
    expect(remove.top).toBeGreaterThanOrEqual(trayBounds.top);

    // The pills the composer has no room for stay reachable by scrolling the tray.
    const trayElement = container.querySelector<HTMLElement>(
      '[data-testid="composer-attachment-tray"]',
    )!;
    expect(trayElement.scrollHeight).toBeGreaterThan(trayElement.clientHeight);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
