/**
 * @vitest-environment jsdom
 */
import React, { createRef } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Text, type View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MenuRoot, MenuTrigger } from "./menu-root";

beforeEach(() => vi.stubGlobal("React", React));
afterEach(cleanup);

describe("MenuTrigger", () => {
  it("forwards its rendered trigger to callers", () => {
    const triggerRef = createRef<View>();

    render(
      <MenuRoot>
        <MenuTrigger ref={triggerRef} accessibilityLabel="Open menu">
          <Text>Open</Text>
        </MenuTrigger>
      </MenuRoot>,
    );

    expect(triggerRef.current).not.toBeNull();
  });

  it("forwards external onPress while toggling the menu", () => {
    const onPress = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <MenuRoot open={false} onOpenChange={onOpenChange}>
        <MenuTrigger accessibilityLabel="Open menu" onPress={onPress}>
          <Text>Open</Text>
        </MenuTrigger>
      </MenuRoot>,
    );

    fireEvent.click(screen.getByLabelText("Open menu"));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });
});
