import {
  expectBuiltinPluginSettings,
  openBuiltinPluginSettings,
  test,
} from "../support/helpers/builtin-plugin-settings";

test("a built-in plugin's settings link opens its screen", async ({
  page,
  builtinSettingsHost,
}) => {
  await openBuiltinPluginSettings(page, builtinSettingsHost);
  await expectBuiltinPluginSettings(page);
});
