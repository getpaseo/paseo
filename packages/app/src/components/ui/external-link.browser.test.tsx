import { cleanup, render } from "@testing-library/react";
import { Pressable, Text } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import { ExternalLink } from "./external-link";

afterEach(cleanup);

const DEFAULT_CURSOR_STYLE = { cursor: "default" } as object;

describe("ExternalLink", () => {
  it("resolves the pointer cursor on the link element through real styles", () => {
    const { getByRole, getByTestId } = render(
      <>
        <ExternalLink href="https://paseo.sh/docs" label="Docs" />
        <Pressable testID="default-control" style={DEFAULT_CURSOR_STYLE}>
          <Text>Default</Text>
        </Pressable>
      </>,
    );

    expect(getComputedStyle(getByRole("link", { name: "Docs" })).cursor).toBe("pointer");
    expect(getComputedStyle(getByTestId("default-control")).cursor).toBe("default");
  });
});
