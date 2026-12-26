import React, { act, createRef, useCallback, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsRow } from "@/components/settings";
import { Field, FormTextInput } from "./form-field";
import { SearchField } from "./search-field";
import type { EditingTextInputHandle } from "./text-input";

interface MountedSurface {
  root: Root;
  container: HTMLDivElement;
}

const mounted: MountedSurface[] = [];

function mount(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  mounted.push({ root, container });
  return container;
}

function typeText(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (!setter) throw new Error("Expected native value setter");
  setter.call(input, value);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: value }));
}

function clickElement(element: Element | null): void {
  if (!element) throw new Error("Expected element to click");
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

afterEach(() => {
  for (const item of mounted.splice(0)) {
    act(() => item.root.unmount());
    item.container.remove();
  }
});

describe("FormTextInput", () => {
  it("focuses the inner input when the outer frame is pressed, skips the frame in tab order, and suppresses inner outline", () => {
    const container = mount(
      <>
        <FormTextInput testID="host" placeholder="Host" />
        <FormTextInput testID="port" placeholder="Port" />
      </>,
    );
    const frame = container.querySelector<HTMLElement>('[data-testid="host-container"]');
    const hostInput = container.querySelector<HTMLInputElement>('[data-testid="host"]');
    const portInput = container.querySelector<HTMLInputElement>('[data-testid="port"]');
    if (!frame || !hostInput || !portInput) throw new Error("Expected frame and inputs");

    expect(frame.tabIndex).toBe(-1);
    const sequentialTabStops = Array.from(
      container.querySelectorAll<HTMLElement>('input, [tabindex="0"]'),
    );
    expect(sequentialTabStops).toEqual([hostInput, portInput]);
    expect(getComputedStyle(hostInput).outlineWidth).toBe("0px");
    expect(document.activeElement).not.toBe(hostInput);

    clickElement(frame);
    expect(document.activeElement).toBe(hostInput);
  });

  it("supports inline clearable affordance and stays synced with imperative replaceText", () => {
    const onChangeText = vi.fn();
    const onClear = vi.fn();
    const inputRef = createRef<EditingTextInputHandle>();
    const container = mount(
      <FormTextInput
        ref={inputRef}
        testID="query"
        clearable
        clearTestID="query-clear"
        onChangeText={onChangeText}
        onClear={onClear}
      />,
    );

    expect(container.querySelector('[data-testid="query-clear"]')).toBeNull();
    const input = container.querySelector<HTMLInputElement>('[data-testid="query"]');
    if (!input) throw new Error("Expected input");

    act(() => {
      typeText(input, "claude");
    });
    const clearButton = container.querySelector('[data-testid="query-clear"]');
    expect(clearButton).not.toBeNull();

    clickElement(clearButton);
    expect(input.value).toBe("");
    expect(onChangeText).toHaveBeenLastCalledWith("");
    expect(onClear).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="query-clear"]')).toBeNull();

    act(() => {
      inputRef.current?.replaceText("sonnet");
    });
    expect(container.querySelector('[data-testid="query-clear"]')).not.toBeNull();
  });

  it("toggles secureTextEntry via revealable without external wrappers", () => {
    const container = mount(
      <FormTextInput
        testID="secret"
        secureTextEntry
        revealable
        revealTestID="secret-toggle"
        revealAccessibilityLabel="Show password"
        hideAccessibilityLabel="Hide password"
      />,
    );
    const input = container.querySelector<HTMLInputElement>('[data-testid="secret"]');
    const toggle = container.querySelector('[data-testid="secret-toggle"]');
    if (!input || !toggle) throw new Error("Expected password input and reveal toggle");

    expect(input.type).toBe("password");
    expect(toggle.getAttribute("aria-label")).toBe("Show password");

    clickElement(toggle);
    expect(input.type).toBe("text");
    expect(toggle.getAttribute("aria-label")).toBe("Hide password");

    clickElement(toggle);
    expect(input.type).toBe("password");
  });

  it("renders flush multiline textareas with top alignment and monospace when requested", () => {
    const container = mount(
      <FormTextInput
        testID="script-cmd"
        appearance="flush"
        multiline
        numberOfLines={4}
        monospace
      />,
    );
    const frame = container.querySelector<HTMLElement>('[data-testid="script-cmd-container"]');
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="script-cmd"]');
    if (!frame || !textarea) throw new Error("Expected flush textarea");

    expect(getComputedStyle(frame).borderTopWidth).toBe("0px");
    expect(getComputedStyle(textarea).outlineWidth).toBe("0px");
    expect(getComputedStyle(textarea).fontFamily).toContain("monospace");
  });
});

function SearchHarness() {
  const [value, setValue] = useState("");
  const handleChange = useCallback((next: string) => setValue(next), []);
  return (
    <SearchField
      value={value}
      onChangeText={handleChange}
      placeholder="Search models..."
      clearAccessibilityLabel="Clear search"
      clearOnEscape
      testID="models-search"
      clearTestID="models-search-clear"
    />
  );
}

describe("SearchField", () => {
  it("shares FormTextInput chrome, clears via button, and clears on Escape", () => {
    const container = mount(<SearchHarness />);
    const input = container.querySelector<HTMLInputElement>('[data-testid="models-search"]');
    const frame = container.querySelector('[data-testid="models-search-container"]');
    if (!input || !frame) throw new Error("Expected SearchField input and container");

    expect(getComputedStyle(input).outlineWidth).toBe("0px");

    act(() => {
      typeText(input, "opus");
    });
    const clearButton = container.querySelector('[data-testid="models-search-clear"]');
    expect(clearButton).not.toBeNull();

    clickElement(clearButton);
    expect(input.value).toBe("");
    expect(container.querySelector('[data-testid="models-search-clear"]')).toBeNull();

    act(() => {
      typeText(input, "haiku");
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(input.value).toBe("");
  });
});

describe("Field", () => {
  it("draws its error and the invalid input in the color a settings row uses for an error", () => {
    const container = mount(
      <>
        <SettingsRow label="Name" error="Could not save" errorTestID="row-error" />
        <Field label="Name" error="Could not save" errorTestID="field-error">
          <FormTextInput testID="name" invalid />
        </Field>
      </>,
    );
    const styleOf = (testID: string): CSSStyleDeclaration => {
      const element = container.querySelector(`[data-testid="${testID}"]`);
      if (!element) throw new Error(`Expected ${testID}`);
      return getComputedStyle(element);
    };

    const rowErrorColor = styleOf("row-error").color;

    expect(styleOf("field-error").color).toBe(rowErrorColor);
    expect(styleOf("name-container").borderTopColor).toBe(rowErrorColor);
  });
});
