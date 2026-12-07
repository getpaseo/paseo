import { describe, expect, it } from "vitest";
import { lucideBaseNames, readLucideBarrel } from "../../../scripts/lucide-icon-names.mjs";
import { isLucideIconName } from ".";
import { LUCIDE_BASE_NAMES } from "./names";

describe("Lucide icon names", () => {
  it("match the installed lucide-react-native; regenerate with npm run generate:lucide-icon-names", () => {
    expect(LUCIDE_BASE_NAMES.split(" ")).toEqual(lucideBaseNames(readLucideBarrel().barrel));
  });

  it("accept an icon under each of its exported spellings", () => {
    expect(["Settings", "SettingsIcon", "LucideSettings", "Loader2"].every(isLucideIconName)).toBe(
      true,
    );
  });

  it("reject what the barrel exports besides icons", () => {
    expect(
      ["Icon", "createLucideIcon", "LucideProvider", "useLucideContext", "settings", ""].some(
        isLucideIconName,
      ),
    ).toBe(false);
  });
});
